/**
 * Delete `merchant_memory` rows that map a merchant to an income category when
 * that merchant has only ever produced outflows.
 *
 * `blocksNegativeIncome` stops the AI writing these in the first place, but it
 * arrived after `recordAiChoice` had already stored some — and the veto turns a
 * stored one into a *permanent silent block*: every future charge from that
 * merchant hits the memory pass, gets vetoed, and stays uncategorized with
 * nothing on screen to say why. Clearing them is the other half of the guard.
 *
 * Only `ai` rows, and only where the merchant has **no** inflow at all. A
 * merchant seen on both sides (`MOBILE DEPOSIT` — real deposits plus a
 * reversal) is genuinely ambiguous and is left for a person to decide.
 *
 *   bun scripts/prune-income-memory.ts            # report only
 *   bun scripts/prune-income-memory.ts --apply
 */
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db, schema } from "~/.server/db";
import { createBackup } from "~/.server/backups";

const apply = process.argv.includes("--apply");

const rows = await db
  .select({
    id: schema.merchantMemory.id,
    merchant: schema.merchantMemory.normalizedMerchant,
    source: schema.merchantMemory.source,
    category: schema.categories.name,
    inflows: sql<number>`sum(case when ${schema.transactions.amountCents} > 0 then 1 else 0 end)`,
    outflows: sql<number>`sum(case when ${schema.transactions.amountCents} < 0 then 1 else 0 end)`,
  })
  .from(schema.merchantMemory)
  .innerJoin(schema.categories, eq(schema.categories.id, schema.merchantMemory.categoryId))
  .innerJoin(
    schema.transactions,
    eq(schema.transactions.merchant, schema.merchantMemory.normalizedMerchant),
  )
  .where(eq(schema.categories.spendingClass, "income"))
  .groupBy(schema.merchantMemory.id);

const doomed = rows.filter((r) => r.source === "ai" && r.inflows === 0 && r.outflows > 0);
const ambiguous = rows.filter((r) => r.inflows > 0 && r.outflows > 0);

for (const r of doomed) console.log(`  delete  ${r.merchant}  ->  ${r.category}  (${r.outflows} outflows, no inflow)`);
for (const r of ambiguous) console.log(`  keep    ${r.merchant}  ->  ${r.category}  (${r.inflows} in / ${r.outflows} out — ambiguous, yours to call)`);
console.log(`\n${doomed.length} to delete, ${ambiguous.length} left for review`);

if (!apply) {
  console.log("report only — pass --apply to write");
  process.exit(0);
}
if (doomed.length === 0) process.exit(0);

console.log(`backup: ${await createBackup("before-income-memory-prune")}`);
await db.delete(schema.merchantMemory).where(
  inArray(schema.merchantMemory.id, doomed.map((r) => r.id)),
);
console.log(`deleted ${doomed.length} rows`);
