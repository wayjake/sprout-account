import { createClient } from "@libsql/client";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import fs from "node:fs";
import path from "node:path";
import { db, dbPath, isEmbeddedReplica, rawClient, schema } from "~/.server/db";
import { STARTER_CATEGORIES } from "~/db/starter-categories";

/**
 * Every table that holds real household data, in an order that happens to be
 * FK-safe for delete (children before parents) — though with
 * `defer_foreign_keys` on, order stops mattering; see `restoreBackup`.
 */
const DATA_TABLES = [
  schema.amazonMatches,
  schema.amazonOrderItems,
  schema.amazonOrders,
  schema.transferRejections,
  schema.transactionSplits,
  schema.stagedRows,
  schema.bulkFiles,
  schema.transactions,
  schema.balanceSnapshots,
  schema.csvMappings,
  schema.merchantMemory,
  schema.importBatches,
  schema.importSessions,
  schema.categories,
  schema.accounts,
] as const;

/**
 * Backups are plain SQLite files in data/backups/, named by convention:
 *   <YYYY-MM-DD_HH-mm-ss>__<label>.db
 * The label is a sanitized human note ("before-import", "pre-restore", …).
 */

export const BACKUPS_DIR = path.join(path.dirname(dbPath), "backups");

const NAME_RE = /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})__([A-Za-z0-9._-]*)\.db$/;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");

function timestamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

export function sanitizeLabel(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .slice(0, 40);
}

/** Resolve a backup filename safely inside BACKUPS_DIR (no traversal). */
function backupPath(filename: string): string | null {
  if (!NAME_RE.test(filename)) return null;
  const full = path.join(BACKUPS_DIR, filename);
  return full.startsWith(BACKUPS_DIR) ? full : null;
}

export interface BackupInfo {
  filename: string;
  label: string;
  createdAt: string; // from the filename convention
  sizeBytes: number;
}

export function listBackups(): BackupInfo[] {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  return fs
    .readdirSync(BACKUPS_DIR)
    .map((filename) => {
      const m = NAME_RE.exec(filename);
      if (!m) return null;
      const stat = fs.statSync(path.join(BACKUPS_DIR, filename));
      return {
        filename,
        label: m[2] || "(no label)",
        createdAt: `${m[1].slice(0, 10)} ${m[1].slice(11).replace(/-/g, ":")}`,
        sizeBytes: stat.size,
      };
    })
    .filter((b): b is BackupInfo => b !== null)
    .sort((a, b) => b.filename.localeCompare(a.filename));
}

/** Online backup of the live db (VACUUM INTO) — safe while the app is running. */
export async function createBackup(label: string): Promise<string> {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const filename = `${timestamp()}__${sanitizeLabel(label)}.db`;
  const target = path.join(BACKUPS_DIR, filename).replace(/'/g, "''");
  await rawClient().execute(`VACUUM INTO '${target}'`);
  return filename;
}

function isSqliteFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, "r");
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    return head.equals(SQLITE_MAGIC);
  } catch {
    return false;
  }
}

/**
 * Replace the live database with a backup. A "pre-restore" safety backup of
 * the current state is taken first.
 *
 * Under Turso, the live db is an embedded replica — the local file carries
 * replication metadata tied to the primary, so it can no longer just be
 * swapped for the backup file wholesale (that would desync the replica, not
 * restore it). Instead the backup is opened as its own standalone local
 * db, every table is read out of it, and the live tables are wiped and
 * reloaded through the normal write path in one transaction —
 * `defer_foreign_keys` lets every table's rows be deleted and reinserted in
 * any order, including the self-referencing `transactions.transferPeerId`.
 */
export async function restoreBackup(filename: string): Promise<string | null> {
  const source = backupPath(filename);
  if (!source || !fs.existsSync(source)) return "Backup not found.";
  if (!isSqliteFile(source)) return "That file is not a SQLite database.";

  await createBackup("pre-restore");

  const backupClient = createClient({ url: `file:${source}` });
  let snapshot: { table: (typeof DATA_TABLES)[number]; rows: Record<string, unknown>[] }[];
  try {
    snapshot = await Promise.all(
      DATA_TABLES.map(async (table) => ({
        table,
        rows: await readBackupTable(backupClient, table),
      })),
    );
  } finally {
    backupClient.close();
  }

  await db.transaction(async (tx) => {
    await tx.run(sql`PRAGMA defer_foreign_keys = ON`);
    for (const { table } of snapshot) await tx.delete(table).run();
    for (const { table, rows } of snapshot) {
      // Chunked, because one multi-row insert binds a parameter per column per
      // row and SQLite caps how many a statement may carry: a household's
      // ledger is tens of thousands of rows and reloading it in one statement
      // fails outright with "too many SQL variables". The chunk is sized in
      // *parameters* rather than rows, since the widest table here has 15
      // columns and the narrowest 3.
      const perChunk = Math.max(
        1,
        Math.floor(MAX_INSERT_PARAMS / Object.keys(getTableColumns(table)).length),
      );
      for (let i = 0; i < rows.length; i += perChunk) {
        await tx.insert(table).values(rows.slice(i, i + perChunk) as never).run();
      }
    }
  });
  return null;
}

/**
 * Bound parameters one insert may carry. SQLite's own default ceiling is 32766
 * (999 on builds older than 3.32); well under either leaves room for the limit
 * a future libSQL build might pick without making the restore a row-at-a-time
 * loop, which under Turso would be one network round trip per row.
 */
const MAX_INSERT_PARAMS = 900;

/**
 * Read one table out of a backup, keeping only the columns the *current*
 * schema has and taking nothing from the backup that it doesn't.
 *
 * `select *` and an explicit column intersection, rather than the obvious
 * `drizzle.select().from(table)`: that builds its column list from the live
 * schema and asks the backup for columns it may never have had. Every column
 * added to a table since a backup was taken — `accounts.statement_day` is the
 * most recent — would make that query fail with `no such column` and render
 * every older backup unrestorable, which is the one thing a backup may not do.
 * A column the backup lacks is simply absent from the insert, so the live
 * default fills it; a column it has and the schema has since dropped is
 * ignored the same way.
 */
async function readBackupTable(
  client: ReturnType<typeof createClient>,
  table: (typeof DATA_TABLES)[number],
): Promise<Record<string, unknown>[]> {
  const columns = getTableColumns(table);
  const result = await client.execute(`select * from "${getTableName(table)}"`);
  const at = new Map(result.columns.map((name, index) => [name, index]));
  return result.rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const [property, column] of Object.entries(columns)) {
      const index = at.get(column.name);
      if (index != null) out[property] = row[index];
    }
    return out;
  });
}

export function deleteBackup(filename: string): string | null {
  const full = backupPath(filename);
  if (!full || !fs.existsSync(full)) return "Backup not found.";
  fs.rmSync(full);
  return null;
}

/** Import an external .db file into the backups folder (naming convention applied). */
export function importBackupFile(
  buffer: Buffer,
  originalName: string,
): { filename: string } | { error: string } {
  if (!buffer.subarray(0, 16).equals(SQLITE_MAGIC)) {
    return { error: "That file is not a SQLite database." };
  }
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const label = sanitizeLabel(originalName.replace(/\.db$/i, "")) || "imported";
  const filename = `${timestamp()}__${label}.db`;
  fs.writeFileSync(path.join(BACKUPS_DIR, filename), buffer);
  return { filename };
}

/**
 * Wipe all data (after a "pre-reset" safety backup) and reseed the starter
 * categories, leaving a fresh household.
 */
export async function clearDatabase(): Promise<void> {
  await createBackup("pre-reset");
  await db.transaction(async (tx) => {
    await tx.run(sql`PRAGMA defer_foreign_keys = ON`);
    for (const table of DATA_TABLES) await tx.delete(table).run();
    await tx.insert(schema.categories).values(STARTER_CATEGORIES).run();
  });
  // VACUUM rewrites the database file. That is safe for a standalone local
  // database, but not for an embedded replica: its file/WAL are owned by the
  // replication engine, and rewriting them can make the next incoming frame
  // fail with WalConflict. The primary will reclaim its own space separately.
  if (!isEmbeddedReplica) {
    try {
      await rawClient().execute("VACUUM");
    } catch {
      // Best effort only — the data wipe already committed.
    }
  }
}
