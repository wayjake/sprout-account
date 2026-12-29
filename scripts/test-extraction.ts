/**
 * Run real statements through the same extraction path the imports use and
 * check that they tie out — the exact arithmetic `finalize` blocks a bulk run
 * on. This exists because the failure mode of statement extraction is silent
 * and statistical (a sign convention drifting mid-document, a miscounted wall
 * of identical lines), so the only meaningful test is the genuine article: a
 * real PDF, the real chunking, the real model.
 *
 * Usage:
 *   npm run test:extraction                                  # the fixture suite
 *   npm run test:extraction -- "<statement.pdf>" [accountType]
 *
 * With no arguments it runs every checked-in fixture, each one kept because it
 * broke extraction in a distinct way — the circumstances stay stapled to the
 * test:
 *
 * - apple-card-march-2026.pdf: walls of identical dispute credits the model
 *   miscounts, plus dozens of $0.05 Daily Cash Adjustment sub-lines. Exercises
 *   the signed (liability) text-layer audit and the transcribe-and-flip sign
 *   contract.
 * - wells-fargo-checking-jan-2026.pdf: every amount unsigned in
 *   Deposits/Withdrawals columns with a running-balance column to ignore, a
 *   checks summary that re-lists rows, and year-less M/D dates. AI-only
 *   extraction was off by $23,106.53 on this file. Exercises the columnar
 *   (bank) audit.
 * - bmo-heloc-july-2026.pdf: a mortgage servicer's billing statement, which
 *   breaks the reader three ways at once. Every amount prints unsigned, so a
 *   payment is only a payment by its wording; each row prints its Transaction
 *   Amount plus the five columns it was *allocated* across, and a payment
 *   applied wholly to interest is printed a second time with the amount moved
 *   into the Finance Charges column; and the cycle's interest is never a
 *   transaction line at all, appearing only in the summary block. AI
 *   extraction returned seven rows that missed the balance movement by
 *   thousands — every payment sign-flipped, two counted twice, the interest
 *   missing — and no prompt can fix the third of those. Exercises the
 *   servicer audit and its bucket proof, and the placement of an undated
 *   opening balance on a statement that does print a period.
 * - bmo-heloc-august-2026.pdf: the same servicer, one month on, held by the
 *   text layer rather than the layout. Its table cells arrive as a single run
 *   with nothing between them, so the payment row's description reads
 *   "PAYMENTLATE CHARGE" — the payment cell glued to the next column's
 *   wording. The credit keywords were anchored at both ends, found no boundary
 *   between the T and the L, and classified the payment as a charge against
 *   a summary printing $0.00 of charges; the bucket proof declined, as it
 *   should have, and the statement was held with the AI's own two rows, whose
 *   net was nowhere near the month's small balance movement. Exercises the
 *   bucket proof's tolerance of a glued description, and the cross-check of
 *   the summary's finance charge against the periodic-rate table that
 *   derives it.
 * - bmo-heloc-september-2026.pdf: the same servicer in a month with "NO
 *   TRANSACTION ACTIVITY": the balance moves by the finance charge alone,
 *   which prints only in the summary. The model returned no rows, and the
 *   tie-out was skipped for an empty statement, so it committed a month's
 *   interest short of its own anchors. Exercises the tie-out on a zero-row
 *   statement and the servicer audit's acceptance of an empty table the
 *   summary confirms.
 * - bmo-heloc-november-2026.pdf: the same servicer with a draw and the line's
 *   annual fee in one cycle. The fee row prints no Transaction Amount and
 *   moves $75 between the Fees and Other columns (+75 / -75), because it was
 *   already folded into the finance charge; its description arrives glued as
 *   "PAYMENTELOC ANNUAL FEE". Read off the Fees column alone it became a $75
 *   payment, the payments bucket missed the summary by exactly that, and a
 *   statement carrying a large construction draw was held. Exercises the
 *   skip for a zero-transaction row whose allocation columns cancel.
 * - amex-everyday-feb-2026.pdf: prints no statement period at all and dates its
 *   "Previous Balance" nowhere, so the model had nothing to put in the opening
 *   balance's date and dropped the entry outright. That statement then ties out
 *   against nothing — the check below is gated on holding both ends — while its
 *   first day's rows, undefended by the clamp that an opening anchor would have
 *   supplied, land in the window belonging to the month before. A folder of
 *   eight of these reported three periods out of balance with every statement
 *   individually perfect. Exercises the undated-balance path and the text-layer
 *   recovery in `fillMissingBalances`.
 *
 * accountType defaults to credit_card for a single file. Needs
 * OPENROUTER_API_KEY (and honours OPENROUTER_MODEL_PDF) from .env, which bun
 * loads automatically. Exits 0 when every statement ties out cleanly, 1 when
 * any would have been held.
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { extractFromPdf } from "~/.server/import/pdf";
import { isAccountType, isLiability } from "~/lib/accounts";
import type { AccountType } from "~/db/schema";
import { formatCents } from "~/lib/money";

const FIXTURES: { file: string; accountType: AccountType }[] = [
  { file: "apple-card-march-2026.pdf", accountType: "credit_card" },
  { file: "wells-fargo-checking-jan-2026.pdf", accountType: "checking" },
  { file: "amex-everyday-feb-2026.pdf", accountType: "credit_card" },
  { file: "bmo-heloc-july-2026.pdf", accountType: "line_of_credit" },
  { file: "bmo-heloc-august-2026.pdf", accountType: "line_of_credit" },
  { file: "bmo-heloc-september-2026.pdf", accountType: "line_of_credit" },
  { file: "bmo-heloc-november-2026.pdf", accountType: "line_of_credit" },
];

const args = process.argv.slice(2).filter((a) => a !== "--dump");
const dump = process.argv.includes("--dump");
const [pathArg, typeArg] = args;

async function runOne(path: string, accountType: AccountType): Promise<boolean> {
  const buffer = readFileSync(path);
  console.log(`Extracting ${basename(path)} as ${accountType} (${buffer.length} bytes)…`);
  const started = Date.now();
  const result = await extractFromPdf(buffer, basename(path), {
    kind: "transaction",
    accountType,
  });
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)}s.\n`);

  if (dump) {
    const out = `${basename(path)}.extraction.json`;
    await Bun.write(out, JSON.stringify(result, null, 2));
    console.log(`Wrote ${out}\n`);
  }

  const net = result.transactions.reduce((n, t) => n + t.amountCents, 0);
  const credits = result.transactions.filter((t) => t.amountCents > 0);
  const opening = result.balances.find((b) => b.kind === "opening");
  const closing = result.balances.find((b) => b.kind === "closing");

  console.log(`Period:       ${result.statementStart} → ${result.statementEnd}`);
  console.log(`Account:      ${result.institutionName} · ${result.accountName} ··${result.accountLastFour}`);
  console.log(`Opening:      ${opening ? `${opening.date}  ${formatCents(opening.balanceCents)}` : "—"}`);
  console.log(`Closing:      ${closing ? `${closing.date}  ${formatCents(closing.balanceCents)}` : "—"}`);
  console.log(`Rows:         ${result.transactions.length} (${credits.length} credits)`);
  console.log(`Rows net:     ${formatCents(net)}`);
  if (opening && closing) {
    const expected = closing.balanceCents - opening.balanceCents;
    console.log(`Balances move ${formatCents(expected)} → off by ${formatCents(net - expected)}`);
  }
  if (isLiability(accountType) && result.balances.length > 0) {
    const sign = result.balances.every((b) => b.balanceCents < 0)
      ? "all negative (owed) ✓"
      : "NOT all negative";
    console.log(`Balance signs: ${sign}`);
  }

  if (result.problems.length > 0) {
    console.log(`\nProblems:`);
    for (const p of result.problems) console.log(`  - ${p}`);
  }

  // A statement missing either end is the one failure `blocked` cannot report:
  // the tie-out above needs both figures, so an extraction that dropped one
  // sails through with nothing to disagree with it, and only reveals itself a
  // month later when the period fails against the statement before it. Fail it
  // here, or a regression that stops recovering an undated balance looks green.
  if (!opening || !closing) {
    console.log(
      `\nUNCHECKABLE — no ${!opening ? "opening" : "closing"} balance, so nothing verifies these rows.\n`,
    );
    return false;
  }

  console.log(
    result.blocked
      ? "\nBLOCKED — this statement would be held.\n"
      : "\nTies out — this statement would commit.\n",
  );
  return !result.blocked;
}

if (pathArg) {
  const accountType = typeArg ?? "credit_card";
  if (!isAccountType(accountType)) {
    console.error(`Not an account type: ${accountType}`);
    process.exit(2);
  }
  process.exit((await runOne(pathArg, accountType)) ? 0 : 1);
}

let failed = 0;
for (const fixture of FIXTURES) {
  let ok = false;
  try {
    ok = await runOne(join(import.meta.dir, "fixtures", fixture.file), fixture.accountType);
  } catch (err) {
    // A dead API key or an empty balance is a broken test run, not a broken
    // extraction — say which fixture it hit and keep going, so one outage
    // still reports on whatever it didn't reach.
    console.log(`\nERRORED — ${err instanceof Error ? err.message : String(err)}\n`);
  }
  if (!ok) failed++;
  console.log("─".repeat(60));
}
console.log(
  failed === 0
    ? `All ${FIXTURES.length} fixtures tie out.`
    : `${failed} of ${FIXTURES.length} fixtures FAILED.`,
);
process.exit(failed === 0 ? 0 : 1);
