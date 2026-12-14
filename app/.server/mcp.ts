import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { db, schema } from "~/.server/db";
import {
  MAX_BULK_FILES,
  answerBulkQuestion,
  bulkFilesFor,
  bulkProgress,
  bulkStep,
  createBulkRun,
  parseQuestion,
  retryBulkFile,
  setBulkPaused,
  type BulkAnswer,
  type BulkProgress,
  type BulkUploadFile,
} from "~/.server/import/bulk";
import { isPdf } from "~/.server/import/intake";
import { AiError } from "~/.server/openrouter";
import { statementPlan } from "~/.server/statements";
import { accountLabel, isAccountType, resolveAccountKind } from "~/lib/accounts";
import { ACCOUNT_KINDS, ACCOUNT_TYPES, type BulkFile } from "~/db/schema";

/**
 * The bulk statement import, exposed as MCP tools so an agent (Claude Code) can
 * drive it: find what is outstanding, point it at PDFs on disk, step the run,
 * and relay the questions the run cannot answer for itself.
 *
 * **It lives inside the app server on purpose, not in a stdio process of its
 * own.** `stepsInFlight` in `bulk.ts` is what stops two drivers extracting the
 * same statement twice, and it only holds within one process — an agent
 * stepping a run that the `/import/bulk/:id` page is also stepping is exactly
 * the two-drivers case. So the tools are thin wrappers over the same functions
 * `api/bulk/step` calls, and nothing here re-implements a phase.
 *
 * The run state is all in the database, as it is for the browser driver, so an
 * agent and the run view can take turns on one run: either can pick it up
 * where the other left off.
 */

const DEFAULT_BUDGET_SECONDS = 120;
const MAX_BUDGET_SECONDS = 600;

/**
 * Where new statements land on this machine, if somebody has said. Read from
 * `.env` rather than written into the instructions, because the path is this
 * household's and the repository is public.
 */
function statementInbox(): string | null {
  const raw = process.env.SPROUT_STATEMENT_INBOX?.trim();
  if (!raw) return null;
  return raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
}

/**
 * What an agent is told on connecting — Claude Code puts this in its context.
 * It carries the things no single tool description can: the order the tools go
 * in, what the statuses mean, how long a run takes (measured: 10–30 s a
 * statement across eight past runs), and what "done" does and doesn't promise.
 */
function serverInstructions(): string {
  const inbox = statementInbox();
  return [
    "Sprout Account is the user's local household ledger. These tools drive its Bulk Statement Import: PDF bank, card and loan statements in, ledger transactions out.",
    "",
    "Flow:",
    "1. statements_outstanding — which statements each account is missing (by month).",
    inbox
      ? `2. Find the PDFs. New statements are downloaded automatically into ${inbox}; look there first. Otherwise ask the user where they are.`
      : "2. Find the PDFs on disk (ask the user where they keep statements if you don't know).",
    "3. import_statements with absolute paths to the PDFs or to a folder of statements. It returns a sessionId at once; nothing is read yet.",
    "4. continue_import with that sessionId, repeatedly, until the report says done. Each statement takes roughly 10–30 seconds of AI reading, so one call (120 s by default) gets through a handful; a folder of 20 needs several calls. A call that returns while the run is still going is progress, not a stall.",
    "5. Report the result to the user from the final report (see 'Reporting').",
    "",
    "Questions: a run stops when it can't tell which account a statement belongs to. Never answer on your own judgement. Show the user the question's prompt, its options and the proposed new account, and pass their choice to answer_question; then continue_import.",
    "",
    "File statuses: queued (not read yet) → identified (account settled) → staged (extracted, waiting for the rest of the run) → committed (in the ledger) → categorized (the run's categorize step has finished with it — NOT a promise that every row got a category). Off the main path: needs_input (waiting on a question), held (extracted but kept out of the ledger for review; becomes committed_after_review or discarded_after_review once the user has dealt with it in the app), skipped (already imported, or skipped by the user), failed (couldn't be read — retry_file reads it again).",
    "Run phases: scan (identify and extract every file) → dedupe → commit → categorize → done. Nothing is committed until every file has been read, so early on the ledger shows no change.",
    "",
    "Reporting: say how many statements went in, how many transactions were added, and how many are still uncategorized (the report's uncategorized.count) with its link — those rows are the user's to file in the register. Name any held or failed statements with their notes. Held statements are never committed by these tools: give the user held.reviewUrl, where they check the statement against the ledger and commit it themselves.",
    "",
    "Links in reports open the app in the browser. Use them to watch a run rather than a dev server's copy of the app, which would step the same run in a second process.",
  ].join("\n");
}

/** A fresh server per request: the stateless transport refuses to be reused. */
export function createSproutMcpServer(origin: string): McpServer {
  const server = new McpServer(
    { name: "sprout-account", version: "1.1.0" },
    { instructions: serverInstructions() },
  );

  server.registerPrompt(
    "import-new-statements",
    {
      title: "Import new statements",
      description:
        "Find which statements are missing, import the new PDFs, see the run through, and report what went in.",
      argsSchema: {
        folder: z
          .string()
          .optional()
          .describe("Folder or file to import from. Defaults to the statement inbox, if one is configured."),
      },
    },
    ({ folder }) => {
      const from = folder?.trim() || statementInbox();
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Import my new statements into Sprout Account.",
                "1. Call statements_outstanding and tell me briefly which statements are missing.",
                from
                  ? `2. Import the PDFs in ${from} with import_statements (autoCreate false).`
                  : "2. Ask me where the statement PDFs are, then import them with import_statements (autoCreate false).",
                "3. Call continue_import until the run is done. If it stops on a question, show me the question and its options and wait for my answer.",
                "4. Report: statements imported, transactions added, how many are still uncategorized (with the link), and anything held or failed (with the notes and the review link). Then call statements_outstanding again and tell me what is still missing.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description:
        "Every account in the ledger, with the identifiers statements are matched on (institution, name, last four) and its statement close day.",
      inputSchema: {
        includeInactive: z.boolean().optional().describe("Include closed/inactive accounts."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ includeInactive }) => {
      const accounts = await db
        .select()
        .from(schema.accounts)
        .where(includeInactive ? undefined : eq(schema.accounts.isActive, true))
        .orderBy(schema.accounts.sortOrder, schema.accounts.name);
      return json(
        accounts.map((a) => ({
          id: a.id,
          label: accountLabel(a),
          institution: a.institution,
          name: a.name,
          accountType: a.accountType,
          kind: a.kind,
          lastFour: a.lastFour,
          statementDay: a.statementDay,
          active: a.isActive,
        })),
      );
    },
  );

  server.registerTool(
    "statements_outstanding",
    {
      title: "Statements to grab",
      description:
        "Which statements each account should have produced by now that are not on file yet, from each account's statement close day — the 'Statements to grab' card on /import/bulk. `outstanding[].missing` is a list of { month: 'YYYY-MM' (the cycle), closeDate: 'YYYY-MM-DD' }; `lastCovered` is the newest statement period already imported. Accounts with no known close day are listed under unknownCloseDay: nothing can be said about them until one of their statements is imported. Use this to tell the user what to download, or to check which PDFs in a folder are new.",
      inputSchema: {
        through: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Count statements closing on or before this date (YYYY-MM-DD). Defaults to today."),
      },
    },
    async ({ through }) => {
      const plan = await statementPlan(through);
      return json({
        through: plan.through,
        missingCount: plan.missingCount,
        outstanding: plan.rows
          .filter((r) => r.missing.length > 0)
          .map((r) => ({
            accountId: r.accountId,
            account: r.label,
            statementDay: r.statementDay,
            lastCovered: r.lastCovered,
            missing: r.missing,
          })),
        upToDate: plan.rows
          .filter((r) => r.statementDay != null && r.missing.length === 0)
          .map((r) => ({ accountId: r.accountId, account: r.label, lastCovered: r.lastCovered })),
        unknownCloseDay: plan.rows
          .filter((r) => r.statementDay == null)
          .map((r) => ({ accountId: r.accountId, account: r.label })),
      });
    },
  );

  server.registerTool(
    "import_statements",
    {
      title: "Import PDF statements",
      description: [
        "Create a Bulk Statement Import run from PDF statements on this machine and return its sessionId at once; then call continue_import to drive it.",
        "`paths` are absolute paths to PDF files or folders. Folders are searched recursively and EVERY PDF found is read by the AI (costing credit), so point at statement folders or name the files — not at Downloads or Documents wholesale.",
        "Each statement is identified from what is printed on it — never from which account you meant it for — matched to an account, extracted, checked against its printed balances, deduplicated against the ledger and the rest of the run, committed, and categorized.",
        "Statements already imported (same file) are skipped automatically, so re-running a growing folder is safe.",
        "If this call errors, check import_status for a run it may already have created before starting another.",
      ].join(" "),
      inputSchema: {
        paths: z.array(z.string()).min(1).describe("Absolute paths to PDF files and/or folders. ~ is expanded."),
        autoCreate: z
          .boolean()
          .optional()
          .describe(
            "Create an account for a statement that matches none (default false: ask instead, which is cheap with you in the loop).",
          ),
        autoCommit: z
          .boolean()
          .optional()
          .describe(
            "Commit each clean statement once the whole run has staged (default true). False leaves every statement held for review in the app.",
          ),
      },
    },
    // Creates and returns, deliberately without driving. A long call that the
    // client gives up on would be retried as a *second* run over the same
    // files — `stepsInFlight` guards a run, not a pair of runs — whereas a
    // continue_import retry just rides along with the step already going.
    async ({ paths, autoCreate, autoCommit }) => {
      let collected: Collected;
      try {
        collected = await collectFiles(paths);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
      const pdfs = collected.files.filter((f) => isPdf({ name: f.name }));
      if (pdfs.length === 0) {
        return fail(
          `No PDF statements found in ${paths.join(", ")}.${
            collected.files.length ? ` (Found only: ${collected.files.slice(0, 5).map((f) => f.name).join(", ")})` : ""
          }`,
        );
      }
      if (pdfs.length > MAX_BULK_FILES) {
        return fail(
          `That is ${pdfs.length} statements. ${MAX_BULK_FILES} is the most one run takes — split it and run the parts one after the other.`,
        );
      }

      const run = await createBulkRun(collected.files, {
        autoCreate: autoCreate ?? false,
        autoCommit: autoCommit ?? true,
      });
      if (run.sessionId == null) return fail("Nothing to import.");

      return json({
        sessionId: run.sessionId,
        url: `${origin}/import/bulk/${run.sessionId}`,
        accepted: run.accepted,
        statements: pdfs.map((f) => f.relPath ?? f.name),
        skippedNonPdf: {
          count: run.skipped.length,
          examples: run.skipped.slice(0, 10),
        },
        next: "Call continue_import with this sessionId.",
      });
    },
  );

  server.registerTool(
    "continue_import",
    {
      title: "Continue an import run",
      description:
        "Drive a bulk import run forward for up to budgetSeconds, then report where it stands. Stops early when the run is done, paused, or waiting on a question. Safe to repeat or retry, and safe while the run view is open in the browser — the server runs one step per run at a time, and a second caller rides along with the step already going.",
      inputSchema: {
        sessionId: z.number().int().positive(),
        budgetSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_BUDGET_SECONDS)
          .optional()
          .describe(`Default ${DEFAULT_BUDGET_SECONDS}.`),
        resume: z
          .boolean()
          .optional()
          .describe("Un-pause a run that was paused (from the app). Without this a paused run is only reported."),
      },
    },
    async ({ sessionId, budgetSeconds, resume }) => {
      const progress = await bulkProgress(sessionId);
      if (!progress) return fail(`No bulk import run ${sessionId}.`);
      if (resume && progress.paused) await setBulkPaused(sessionId, false);
      return json(await drive(sessionId, budgetSeconds ?? DEFAULT_BUDGET_SECONDS, origin));
    },
  );

  server.registerTool(
    "import_status",
    {
      title: "Import run status",
      description:
        "Report a bulk import run without advancing it: every file's status, account and note, open questions, and held statements. Without sessionId, lists recent runs.",
      inputSchema: { sessionId: z.number().int().positive().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ sessionId }) => {
      if (sessionId != null) {
        const report = await runReport(sessionId, origin);
        return report ? json(report) : fail(`No bulk import run ${sessionId}.`);
      }
      const runs = await db
        .select({
          id: schema.importSessions.id,
          status: schema.importSessions.status,
          createdAt: schema.importSessions.createdAt,
        })
        .from(schema.importSessions)
        .where(eq(schema.importSessions.purpose, "bulk"))
        .orderBy(desc(schema.importSessions.id))
        .limit(10);
      const out = [];
      for (const r of runs) {
        const p = await bulkProgress(r.id);
        out.push({
          sessionId: r.id,
          status: r.status,
          createdAt: new Date(Number(r.createdAt) * 1000).toISOString(),
          phase: p?.phase,
          paused: p?.paused,
          waitingOnQuestion: p?.waiting,
          files: p?.total,
          counts: p ? nonZero(p.counts) : undefined,
          url: `${origin}/import/bulk/${r.id}`,
        });
      }
      return json(out);
    },
  );

  server.registerTool(
    "answer_question",
    {
      title: "Answer a run's question",
      description: [
        "Answer the question a bulk run parked on a file (which account a statement belongs to), then continue_import.",
        "Only call this with the user's own answer — show them the question's prompt, options and proposal first. Filing a statement against the wrong account is harder to undo than asking.",
        "choice=account files it under an existing accountId (from the question's options). choice=create makes a new account: omitted fields fall back to the question's proposal, so choice=create alone accepts the proposal as-is. choice=skip leaves the statement out of this run.",
      ].join(" "),
      inputSchema: {
        fileId: z.number().int().positive(),
        choice: z.enum(["account", "create", "skip"]),
        accountId: z.number().int().positive().optional().describe("For choice=account."),
        name: z.string().optional().describe("For choice=create."),
        institution: z.string().optional().describe("For choice=create."),
        accountType: z.enum(ACCOUNT_TYPES).optional().describe("For choice=create."),
        kind: z
          .enum(ACCOUNT_KINDS)
          .optional()
          .describe("For choice=create; only loan types honour 'balance'."),
        lastFour: z.string().optional().describe("For choice=create; exactly four digits."),
      },
    },
    async (args) => {
      const file = await db.query.bulkFiles.findFirst({
        where: eq(schema.bulkFiles.id, args.fileId),
      });
      if (!file) return fail(`No file ${args.fileId} in any run.`);
      if (file.status !== "needs_input") {
        return fail(`File ${args.fileId} isn't waiting on a question (it is ${file.status}).`);
      }

      let answer: BulkAnswer;
      if (args.choice === "skip") {
        answer = { choice: "skip" };
      } else if (args.choice === "account") {
        if (args.accountId == null) return fail("choice=account needs an accountId.");
        answer = { choice: "account", accountId: args.accountId };
      } else {
        const proposal = parseQuestion(file.questionJson)?.proposal;
        const accountType = args.accountType ?? proposal?.accountType;
        if (!isAccountType(accountType)) return fail("choice=create needs an accountType.");
        answer = {
          choice: "create",
          fields: {
            name: args.name ?? proposal?.name ?? "",
            institution: args.institution ?? proposal?.institution ?? "",
            accountType,
            kind: resolveAccountKind(accountType, args.kind ?? proposal?.kind ?? "transaction"),
            lastFour: (args.lastFour ?? proposal?.lastFour ?? "").trim() || null,
          },
        };
      }

      const error = await answerBulkQuestion(file.id, answer);
      if (error) return fail(error);
      const report = await runReport(file.sessionId, origin);
      return json({ answered: file.id, ...report });
    },
  );

  server.registerTool(
    "retry_file",
    {
      title: "Retry a failed statement",
      description:
        "Put a failed statement back in its run's queue for a second read (a failure is usually one flaky AI response), then continue_import.",
      inputSchema: { fileId: z.number().int().positive() },
    },
    async ({ fileId }) => {
      const file = await db.query.bulkFiles.findFirst({
        where: eq(schema.bulkFiles.id, fileId),
      });
      if (!file) return fail(`No file ${fileId} in any run.`);
      if (file.status !== "failed") return fail(`File ${fileId} hasn't failed (it is ${file.status}).`);
      const error = await retryBulkFile(fileId);
      if (error) return fail(error);
      const report = await runReport(file.sessionId, origin);
      return json({ requeued: fileId, ...report });
    },
  );

  return server;
}

// --- driving -----------------------------------------------------------------

/**
 * Step a run until the budget is spent or it has nothing more to do on its own.
 *
 * The exits matter more than the loop. With a question outstanding `bulkStep`
 * returns without doing anything, as it does while paused, so the loop has to
 * stop on `waiting` and `paused` itself or it spins for the whole budget. The
 * no-change guard is a backstop for any other step that turns out to be a
 * no-op, rather than something a known phase relies on.
 */
async function drive(sessionId: number, budgetSeconds: number, origin: string) {
  const deadline = Date.now() + budgetSeconds * 1000;
  let error: string | null = null;
  let last = "";
  let stalled = 0;
  let steps = 0;

  while (Date.now() < deadline) {
    let progress: BulkProgress | null;
    try {
      progress = await bulkStep(sessionId);
    } catch (err) {
      // Every finished file is already recorded, so the run is intact — the
      // next continue_import carries on from the file that failed.
      if (!(err instanceof AiError)) throw err;
      error = `AI request failed: ${err.message}`;
      break;
    }
    steps++;
    if (!progress || progress.done || progress.paused || progress.waiting) break;
    const signature = JSON.stringify([progress.phase, progress.counts, progress.categorize]);
    stalled = signature === last ? stalled + 1 : 0;
    last = signature;
    if (stalled >= 3) break;
  }

  const report = await runReport(sessionId, origin);
  return { stepsThisCall: steps, ...(error ? { error } : {}), ...report };
}

async function runReport(sessionId: number, origin: string) {
  const progress = await bulkProgress(sessionId);
  if (!progress) return null;
  const files = await bulkFilesFor(sessionId);
  const accounts = await db.select().from(schema.accounts);
  const label = new Map(accounts.map((a) => [a.id, accountLabel(a)]));

  // A held statement is settled on /reconcile, and that screen commits or
  // discards the batch without touching `bulk_files` — the file stays `held`
  // for good. Read the batch so a statement the user has since reviewed is
  // reported as what became of it, not as still waiting on them. (Discarding is
  // the common outcome on file: every held statement so far went that way.)
  const batchIds = files.map((f) => f.batchId).filter((id): id is number => id != null);
  const batches = batchIds.length
    ? await db
        .select({ id: schema.importBatches.id, status: schema.importBatches.status })
        .from(schema.importBatches)
        .where(inArray(schema.importBatches.id, batchIds))
    : [];
  const batchStatus = new Map(batches.map((b) => [b.id, b.status]));
  const reviewedAs = (f: BulkFile) => {
    if (f.status !== "held" || f.batchId == null) return null;
    const b = batchStatus.get(f.batchId);
    return b === "committed" || b === "discarded" ? b : null;
  };
  const reviewed = (f: BulkFile) => reviewedAs(f) != null;
  const statusOf = (f: BulkFile) => {
    const r = reviewedAs(f);
    return r ? `${r}_after_review` : f.status;
  };

  const questions = files
    .filter((f) => f.status === "needs_input")
    .map((f) => ({ fileId: f.id, file: f.relPath ?? f.filename, question: parseQuestion(f.questionJson) }));
  const held = files.filter((f) => f.status === "held" && !reviewed(f));
  const failed = files.filter((f) => f.status === "failed").length;
  const uncategorized = await uncategorizedRows(batchIds, origin);

  return {
    sessionId,
    url: `${origin}/import/bulk/${sessionId}`,
    phase: progress.phase,
    done: progress.done,
    paused: progress.paused,
    counts: nonZero(
      files.reduce<Record<string, number>>((acc, f) => {
        acc[statusOf(f)] = (acc[statusOf(f)] ?? 0) + 1;
        return acc;
      }, {}),
    ),
    totals: {
      transactionsAdded: progress.stats.inserted,
      balancesRecorded: progress.stats.balancesRecorded,
      accountsCreated: progress.stats.accountsCreated,
      transfersLinked: progress.stats.transfersLinked + progress.stats.accountsLinked,
      categorizedByRun: progress.stats.categorized,
    },
    uncategorized,
    questions,
    held: held.length
      ? {
          reviewUrl: `${origin}/reconcile/${sessionId}`,
          files: held.map((f) => ({
            fileId: f.id,
            file: f.relPath ?? f.filename,
            account: f.accountId ? label.get(f.accountId) : null,
            note: f.note,
          })),
        }
      : null,
    files: files.map((f) => ({
      fileId: f.id,
      file: f.relPath ?? f.filename,
      status: statusOf(f),
      account: f.accountId ? label.get(f.accountId) : null,
      accountMatchedBy: f.accountAssignment,
      note: f.note,
    })),
    next: nextHint(progress, {
      questions: questions.length,
      held: held.length,
      failed,
      uncategorized: uncategorized.count,
    }),
  };
}

/**
 * The run's transactions still without a category, and a register link that
 * shows them. Not the run's own categorize tally: that counts what the passes
 * filed, and a run that files 70 of 141 rows still finishes "done" with every
 * file marked `categorized` — which reads as all filed unless the remainder is
 * said out loud. The link is the same `category=none` register filter a commit
 * redirects to, scoped to the dates (and the account, when there is one) that
 * the remaining rows span; it can include older unfiled rows in that window,
 * which are the user's to file all the same.
 */
async function uncategorizedRows(batchIds: number[], origin: string) {
  if (batchIds.length === 0) return { count: 0, url: null };
  const t = schema.transactions;
  const rows = await db
    .select({
      accountId: t.accountId,
      n: sql<number>`count(*)`.mapWith(Number),
      from: sql<string>`min(${t.date})`,
      to: sql<string>`max(${t.date})`,
    })
    .from(t)
    .where(and(inArray(t.importBatchId, batchIds), isNull(t.categoryId)))
    .groupBy(t.accountId);
  const count = rows.reduce((n, r) => n + r.n, 0);
  if (count === 0) return { count: 0, url: null };
  const params = new URLSearchParams({ category: "none" });
  if (rows.length === 1) params.set("account", String(rows[0].accountId));
  params.set("from", rows.reduce((m, r) => (r.from < m ? r.from : m), rows[0].from));
  params.set("to", rows.reduce((m, r) => (r.to > m ? r.to : m), rows[0].to));
  return { count, url: `${origin}/transactions?${params}` };
}

function nextHint(
  p: BulkProgress,
  n: { questions: number; held: number; failed: number; uncategorized: number },
): string {
  if (n.questions > 0) {
    return "Waiting on questions: show each one to the user (prompt, options, proposal) and pass their answer to answer_question, then continue_import.";
  }
  if (p.paused) return "Paused from the app. continue_import with resume=true to carry on.";
  if (!p.done) {
    return `Still running (phase: ${p.phase}): call continue_import again. This is normal progress, not a stall.`;
  }
  const parts = ["Done."];
  if (n.uncategorized > 0) {
    parts.push(
      `${n.uncategorized} transaction(s) from this run still have no category — tell the user and give them uncategorized.url to file them.`,
    );
  }
  if (n.held > 0) {
    parts.push(
      `${n.held} statement(s) held and NOT in the ledger — give the user held.reviewUrl and each note; they commit those themselves after checking.`,
    );
  }
  if (n.failed > 0) {
    parts.push(`${n.failed} failed — retry_file reads one again, then continue_import.`);
  }
  return parts.join(" ");
}

// --- files on disk -----------------------------------------------------------

interface Collected {
  files: BulkUploadFile[];
}

/**
 * Turn paths into the same shape a browser upload produces, because folder
 * consensus reads it. A folder picked in the browser sends each file as
 * `<folder>/<sub>/<file>.pdf`, and that relPath is what scopes "the rest of
 * this folder"; files picked one at a time carry none, and the whole run stands
 * in for their folder. Mirroring both keeps an agent-started run settling
 * accounts exactly as the same files dropped on /import/bulk would.
 */
async function collectFiles(paths: string[]): Promise<Collected> {
  const files: BulkUploadFile[] = [];
  const seen = new Set<string>();
  const filePaths = new Map<BulkUploadFile, string>();

  const add = (abs: string, relPath: string | null) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    const file = { name: path.basename(abs), relPath, read: () => fs.readFile(abs) };
    filePaths.set(file, abs);
    files.push(file);
  };

  for (const raw of paths) {
    const expanded = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
    if (!path.isAbsolute(expanded)) throw new Error(`Not an absolute path: ${raw}`);
    const stat = await guard(raw, () => fs.stat(expanded));
    if (stat.isFile()) {
      add(expanded, null);
      continue;
    }
    if (!stat.isDirectory()) throw new Error(`Not a file or folder: ${raw}`);
    const root = path.basename(expanded);
    for (const rel of await guard(raw, () => walk(expanded))) {
      add(path.join(expanded, rel), `${root}/${rel.split(path.sep).join("/")}`);
    }
  }

  // Open every statement now, before a run exists. The files are read lazily
  // inside `createBulkRun`, so a file that can't be opened there would leave a
  // half-registered run behind. Opening, not `access()`, because the macOS
  // privacy guard on ~/Downloads and ~/Documents (TCC) refuses at open time.
  for (const f of files) {
    if (!isPdf({ name: f.name })) continue;
    const abs = filePaths.get(f)!;
    const handle = await guard(abs, () => fs.open(abs, "r"));
    await handle.close();
  }

  // A stable order, so a re-run reads a folder the same way round.
  files.sort((a, b) => (a.relPath ?? a.name).localeCompare(b.relPath ?? b.name));
  return { files };
}

/**
 * Run a filesystem call and turn its failure into something an agent can act
 * on. The case worth naming is a permission refusal: under launchd the server
 * has none of the terminal's privacy grants, and "no such file" would send the
 * agent hunting for a file that is right there.
 */
async function guard<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`No such file or folder: ${label}`);
    if (code === "EPERM" || code === "EACCES") {
      throw new Error(
        `Permission denied reading ${label}. If this is under ~/Downloads, ~/Documents or ~/Desktop, the Sprout server process needs access: System Settings → Privacy & Security → Files and Folders (or Full Disk Access) for ${process.execPath}, then restart the server.`,
      );
    }
    throw err;
  }
}

/** Regular files under `dir`, relative to it, skipping dotfiles and dot-folders. */
async function walk(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const rel = prefix ? path.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(dir, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// --- results -----------------------------------------------------------------

function nonZero(counts: Record<string, number>) {
  return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
}

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}
