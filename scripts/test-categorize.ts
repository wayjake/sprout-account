/**
 * Score a categorization model against the categories somebody chose by hand,
 * using the exact prompt and response schema the app's AI pass sends
 * (`categorize-prompt.ts`). The extraction suite covers the statement model;
 * this is the matching check for `OPENROUTER_MODEL`, so a model change can be
 * compared against the old one before it files a single row.
 *
 * Usage:
 *   bun scripts/test-categorize.ts                                 # OPENROUTER_MODEL
 *   bun scripts/test-categorize.ts --model a/x,b/y                 # compare models side by side
 *   bun scripts/test-categorize.ts --model a/x --min 0.8           # exit 1 below 80% correct
 *
 * The answer key is the household's own ledger, never a fixture in this public
 * repo: every transaction filed by hand (`category_source = 'user'`), plus the
 * newest transaction for each merchant somebody taught merchant memory
 * (`merchant_memory.source = 'user'`). AI- and memory-filed rows are not
 * evidence of anything and are left out.
 *
 * The ledger is opened **read-only** through bun:sqlite rather than through
 * `~/.server/db`: with Turso configured that module makes the file a libSQL
 * replica and syncs it, and nothing but the app's own libSQL client may write
 * to it (see CLAUDE.md). Reading with a plain SQLite handle is safe.
 *
 * Scoring mirrors what the app would do with an answer: below the 0.6
 * confidence floor, or a category that isn't offered, counts as "left
 * uncategorized"; a confident wrong category counts as wrong, which is the
 * failure that matters, because it is written to the row and to merchant
 * memory. The app's liability and negative-income guards are not applied, so
 * a model is scored on its own answers. The row-level output names merchants,
 * so keep it out of anything committed.
 */
import { Database } from "bun:sqlite";
import { z } from "zod";
import { AssignmentsSchema, categorizeSystemPrompt } from "~/.server/categorize-prompt";
import { chatJSON } from "~/.server/openrouter";
import { ACCOUNT_TYPE_LABELS } from "~/lib/accounts";
import type { AccountType } from "~/db/schema";

const AI_BATCH_SIZE = 40; // categorize.ts
const AI_CONFIDENCE_THRESHOLD = 0.6; // categorize.ts

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const models = (flag("--model") ?? process.env.OPENROUTER_MODEL ?? "anthropic/claude-sonnet-5.6")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);
const minScore = flag("--min") != null ? Number(flag("--min")) : null;

const sqlite = new Database(process.env.DATABASE_PATH ?? "./data/finance.db", {
  readonly: true,
});

const categories = sqlite
  .query(
    "select id, name, spending_class as spendingClass from categories where is_archived = 0 order by sort_order, id",
  )
  .all() as { id: number; name: string; spendingClass: string }[];
const categoryName = new Map(categories.map((c) => [c.id, c.name]));

const accounts = sqlite
  .query(
    "select id, name, institution, account_type as accountType, kind, is_active as isActive from accounts",
  )
  .all() as {
  id: number;
  name: string;
  institution: string;
  accountType: AccountType;
  kind: string;
  isActive: number;
}[];

// Built exactly as categorizeTransactions builds them.
const ownAccountList =
  accounts.map((a) => `- ${a.institution} ${a.name}`).join("\n") || "- (none on file)";
const balanceAccountList = accounts
  .filter((a) => a.kind === "balance" && a.isActive)
  .map(
    (a) =>
      `${a.id}: ${a.institution} ${a.name} (${ACCOUNT_TYPE_LABELS[a.accountType].toLowerCase()})`,
  )
  .join("\n");
const categoryList = categories
  .map((c) => `${c.id}: ${c.name} (${c.spendingClass})`)
  .join("\n");
const system = categorizeSystemPrompt({ ownAccountList, balanceAccountList, categoryList });

type Case = {
  id: number;
  merchant: string;
  description: string;
  amountCents: number;
  date: string;
  expected: number;
};

const byHand = sqlite
  .query(
    `select id, merchant, description, amount_cents as amountCents, date, category_id as expected
       from transactions where category_source = 'user' and category_id is not null`,
  )
  .all() as Case[];
const taught = sqlite
  .query(
    `select t.id, t.merchant, t.description, t.amount_cents as amountCents, t.date, m.category_id as expected
       from merchant_memory m
       join transactions t on t.id = (
         select id from transactions where merchant = m.normalized_merchant order by date desc, id desc limit 1
       )
      where m.source = 'user'`,
  )
  .all() as Case[];

const seen = new Set<number>();
const cases = [...byHand, ...taught].filter(
  (c) => categoryName.has(c.expected) && !seen.has(c.id) && seen.add(c.id),
);
sqlite.close();

if (cases.length === 0) {
  console.error("No hand-filed transactions to score against.");
  process.exit(1);
}
console.log(
  `${cases.length} hand-filed transactions (${byHand.length} filed in the register, ${taught.length} from taught merchants), ${categories.length} categories.\n`,
);

type Result = {
  model: string;
  correct: number;
  wrong: { c: Case; got: number; confidence: number }[];
  unfiled: { c: Case; got: number | null; confidence: number }[];
  missing: number;
  seconds: number;
  error?: string;
};

async function score(model: string): Promise<Result> {
  const result: Result = { model, correct: 0, wrong: [], unfiled: [], missing: 0, seconds: 0 };
  const started = performance.now();
  try {
    for (let i = 0; i < cases.length; i += AI_BATCH_SIZE) {
      const batch = cases.slice(i, i + AI_BATCH_SIZE);
      const answer: z.infer<typeof AssignmentsSchema> = await chatJSON({
        model,
        system,
        user: JSON.stringify(
          batch.map(({ id, merchant, description, amountCents, date }) => ({
            id,
            merchant,
            description,
            amountCents,
            date,
          })),
        ),
        schema: AssignmentsSchema,
        schemaName: "category_assignments",
      });
      const byId = new Map(answer.assignments.map((a) => [a.id, a]));
      for (const c of batch) {
        const a = byId.get(c.id);
        if (!a) {
          result.missing++;
          continue;
        }
        if (
          a.categoryId == null ||
          !categoryName.has(a.categoryId) ||
          a.confidence < AI_CONFIDENCE_THRESHOLD
        ) {
          result.unfiled.push({ c, got: a.categoryId, confidence: a.confidence });
        } else if (a.categoryId === c.expected) {
          result.correct++;
        } else {
          result.wrong.push({ c, got: a.categoryId, confidence: a.confidence });
        }
      }
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  result.seconds = (performance.now() - started) / 1000;
  return result;
}

const results = await Promise.all(models.map(score));
const pct = (n: number) => `${((100 * n) / cases.length).toFixed(1)}%`;
const name = (id: number | null) => (id == null ? "none" : (categoryName.get(id) ?? `#${id}`));

let failed = false;
for (const r of results) {
  console.log("─".repeat(60));
  console.log(r.model);
  if (r.error) {
    console.log(`  ERRORED — ${r.error}`);
    failed = true;
    continue;
  }
  console.log(`  correct      ${r.correct}/${cases.length} (${pct(r.correct)})`);
  console.log(`  wrong        ${r.wrong.length} (${pct(r.wrong.length)}) ← filed, and taught to memory`);
  console.log(`  left unfiled ${r.unfiled.length} (${pct(r.unfiled.length)})`);
  if (r.missing) console.log(`  not answered ${r.missing}`);
  console.log(`  time         ${r.seconds.toFixed(1)}s`);
  for (const w of r.wrong) {
    console.log(
      `    ✗ ${w.c.merchant.slice(0, 40).padEnd(40)} want ${name(w.c.expected)}, got ${name(w.got)} (${w.confidence.toFixed(2)})`,
    );
  }
  for (const u of r.unfiled) {
    console.log(
      `    · ${u.c.merchant.slice(0, 40).padEnd(40)} want ${name(u.c.expected)}, got ${name(u.got)} (${u.confidence.toFixed(2)})`,
    );
  }
  if (minScore != null && r.correct / cases.length < minScore) failed = true;
}
process.exit(failed ? 1 : 0);
