import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db, schema } from "~/.server/db";
import { accountLabel } from "~/lib/accounts";
import { todayISO } from "~/lib/dates";
import {
  inferStatementDay,
  missingCloses,
  type ExpectedClose,
} from "~/lib/statement-schedule";
import type { Account } from "~/db/schema";

/**
 * What to go and download, and for which dates.
 *
 * Every account closes on its own day and closes on it every month, so the
 * statements that are missing are a matter of arithmetic once that day is
 * known — and the day itself is readable from the statements already imported.
 * This module is the pair: infer the day from history and keep it on the
 * account, then subtract what is on file from what the schedule says exists.
 */

/**
 * A file **in hand** covers its period, whether or not it has been committed.
 * `review` is there deliberately: a statement held back by a bulk run because
 * its figures don't tie out is already downloaded, and listing it as one to
 * fetch would send you back to the bank for a file sitting on the screen in
 * front of you. `balances` is there because a balance-only account's statement
 * stages as one.
 */
const COVERING_KINDS = ["statement", "balances"] as const;
const COVERING_STATUSES = ["review", "committed"] as const;

/** Every period end on file per account, oldest first. */
async function periodEndsByAccount(
  accountIds: number[],
): Promise<Map<number, string[]>> {
  const byAccount = new Map<number, string[]>();
  if (accountIds.length === 0) return byAccount;
  const rows = await db
    .select({
      accountId: schema.importBatches.accountId,
      periodEnd: schema.importBatches.periodEnd,
    })
    .from(schema.importBatches)
    .where(
      and(
        inArray(schema.importBatches.accountId, accountIds),
        inArray(schema.importBatches.kind, [...COVERING_KINDS]),
        inArray(schema.importBatches.status, [...COVERING_STATUSES]),
        isNotNull(schema.importBatches.periodEnd),
      ),
    )
    .orderBy(schema.importBatches.periodEnd);
  for (const row of rows) {
    if (row.accountId == null || !row.periodEnd) continue;
    const list = byAccount.get(row.accountId) ?? [];
    list.push(row.periodEnd);
    byAccount.set(row.accountId, list);
  }
  return byAccount;
}

/**
 * Re-read an account's close day from its statement history and store it.
 *
 * Called as each statement commits, so the day sharpens as months accumulate —
 * one statement is enough to seed it and nine make it certain. A day somebody
 * typed in is left alone: `user` outranks the inference, always.
 */
export async function refreshObservedStatementDay(accountId: number): Promise<void> {
  const account = await db.query.accounts.findFirst({
    where: eq(schema.accounts.id, accountId),
  });
  if (!account || account.statementDaySource === "user") return;
  const ends = (await periodEndsByAccount([accountId])).get(accountId) ?? [];
  const day = inferStatementDay(ends);
  if (day == null || day === account.statementDay) return;
  await db
    .update(schema.accounts)
    .set({ statementDay: day, statementDaySource: "observed" })
    .where(eq(schema.accounts.id, accountId));
}

export interface StatementPlanRow {
  accountId: number;
  label: string;
  institution: string;
  name: string;
  statementDay: number | null;
  statementDaySource: Account["statementDaySource"];
  /** The newest period already on file, or null for an account with no imports. */
  lastCovered: string | null;
  missing: ExpectedClose[];
}

export interface StatementPlan {
  rows: StatementPlanRow[];
  /** Statements to fetch across every account — what the heading counts. */
  missingCount: number;
  /** Accounts with no close day yet, which are the ones nothing can be said about. */
  unknownCount: number;
  through: string;
}

/**
 * The download list for every active account, in navigator order.
 *
 * **It also backfills the close day it infers.** The eight accounts already on
 * file imported their statements before this column existed and will never
 * commit them again, so a write here is the only thing that turns years of
 * history into a schedule without a one-off script. It fires once per account —
 * the guard is `statementDay == null`, and the next call finds it set — which
 * matters under Turso, where every write is a network round trip.
 */
export async function statementPlan(through = todayISO()): Promise<StatementPlan> {
  const accounts = await db
    .select()
    .from(schema.accounts)
    .where(eq(schema.accounts.isActive, true))
    .orderBy(schema.accounts.sortOrder, schema.accounts.name);

  const ends = await periodEndsByAccount(accounts.map((a) => a.id));

  const rows: StatementPlanRow[] = [];
  const backfill: { id: number; day: number }[] = [];

  for (const account of accounts) {
    const mine = ends.get(account.id) ?? [];
    const observed = inferStatementDay(mine);
    const day = account.statementDay ?? observed;
    if (account.statementDay == null && observed != null) {
      backfill.push({ id: account.id, day: observed });
    }
    const lastCovered = mine.at(-1) ?? null;
    rows.push({
      accountId: account.id,
      label: accountLabel(account),
      institution: account.institution,
      name: account.name,
      statementDay: day,
      statementDaySource:
        account.statementDaySource ?? (observed != null ? "observed" : null),
      lastCovered,
      missing: day == null ? [] : missingCloses(day, lastCovered, through),
    });
  }

  for (const { id, day } of backfill) {
    await db
      .update(schema.accounts)
      .set({ statementDay: day, statementDaySource: "observed" })
      .where(eq(schema.accounts.id, id));
  }

  return {
    rows,
    missingCount: rows.reduce((n, r) => n + r.missing.length, 0),
    unknownCount: rows.filter((r) => r.statementDay == null).length,
    through,
  };
}
