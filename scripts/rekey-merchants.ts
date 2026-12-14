/**
 * Re-key `transactions.merchant` and `merchant_memory` after a change to
 * `normalizeMerchant`.
 *
 * CLAUDE.md: changing that function changes what matches historical memory, so
 * existing rows have to be re-keyed or memory silently stops hitting. This is
 * that migration, and it is written to be re-runnable — it derives every new
 * key from the row's own `description`, so running it twice is a no-op.
 *
 * The transaction re-key is recoverable (re-run the normalizer over the
 * descriptions again). The memory merge is **not** — collapsing two rows loses
 * one — so a backup is taken before that write, not before the whole run.
 *
 *   bun scripts/rekey-merchants.ts            # report only, writes nothing
 *   bun scripts/rekey-merchants.ts --apply    # take a backup, then write
 */
import { inArray, sql } from "drizzle-orm";
import { db, schema } from "~/.server/db";
import { normalizeMerchant } from "~/.server/categorize";
import { createBackup } from "~/.server/backups";

const apply = process.argv.includes("--apply");

const txns = await db
  .select({
    id: schema.transactions.id,
    description: schema.transactions.description,
    merchant: schema.transactions.merchant,
  })
  .from(schema.transactions);

/** old key -> new key, derived from the descriptions that produced it. */
const remap = new Map<string, string>();
const moved: { id: number; to: string }[] = [];
for (const t of txns) {
  const next = normalizeMerchant(t.description);
  if (next === t.merchant) continue;
  remap.set(t.merchant, next);
  moved.push({ id: t.id, to: next });
}

const keysBefore = new Set(txns.map((t) => t.merchant)).size;
const keysAfter = new Set(txns.map((t) => normalizeMerchant(t.description))).size;
console.log(`transactions : ${moved.length} of ${txns.length} rows re-key`);
console.log(`               ${keysBefore} distinct keys -> ${keysAfter} (${keysBefore - keysAfter} collapsed)`);

const memory = await db.select().from(schema.merchantMemory);
/**
 * Memory keys have already lost the characters the fix removes, so they cannot
 * be re-normalized directly — `%` is long gone by the time a key is stored.
 * The old->new mapping built from the transactions above is the only authority.
 */
const grouped = new Map<string, typeof memory>();
for (const row of memory) {
  const key = remap.get(row.normalizedMerchant) ?? row.normalizedMerchant;
  grouped.set(key, [...(grouped.get(key) ?? []), row]);
}
const merges = [...grouped.entries()].filter(([, g]) => g.length > 1);
console.log(`merchant_mem : ${memory.length} rows -> ${grouped.size} (${memory.length - grouped.size} merged away)`);
for (const [key, g] of merges) {
  console.log(`               ${key}  <=  ${g.map((r) => `${r.normalizedMerchant} [${r.source} x${r.useCount}]`).join(" + ")}`);
}

if (!apply) {
  console.log("\nreport only — pass --apply to write");
  process.exit(0);
}

const backup = await createBackup("before-merchant-rekey");
console.log(`\nbackup: ${backup}`);

// Group the row updates by target key so this is one statement per key rather
// than one per row — under Turso every write is a network round trip.
const byKey = new Map<string, number[]>();
for (const m of moved) byKey.set(m.to, [...(byKey.get(m.to) ?? []), m.id]);
for (const [key, ids] of byKey) {
  await db.update(schema.transactions).set({ merchant: key }).where(inArray(schema.transactions.id, ids));
}
console.log(`updated ${moved.length} transactions across ${byKey.size} keys`);

/**
 * Merge precedence mirrors the live rules (`recordUserChoice` /
 * `recordAiChoice`, and `rules.ts`): a `user` row beats an `ai` one, and
 * `useCount` resolves to **max**, not the sum — the counts describe the same
 * merchant seen under different spellings, not independent evidence.
 */
let merged = 0;
for (const [key, group] of grouped) {
  if (group.length === 1 && group[0].normalizedMerchant === key) continue;
  const winner =
    group.find((r) => r.source === "user") ??
    group.reduce((a, b) => (b.useCount > a.useCount ? b : a));
  const useCount = Math.max(...group.map((r) => r.useCount));
  await db.delete(schema.merchantMemory).where(
    inArray(schema.merchantMemory.id, group.map((r) => r.id)),
  );
  await db.insert(schema.merchantMemory).values({
    normalizedMerchant: key,
    categoryId: winner.categoryId,
    source: winner.source,
    useCount,
    updatedAt: sql`(unixepoch())`,
  });
  merged++;
}
console.log(`rewrote ${merged} merchant_memory keys`);
