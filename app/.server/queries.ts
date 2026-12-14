import { and, asc, desc, eq, gt, inArray, isNull, like, lt, not, or, sql, type SQL } from "drizzle-orm";
import { db, schema } from "~/.server/db";
import { clearedStateFor, clearedWindows, type ClearedWindow } from "~/.server/balances";
import type { SpendingClass } from "~/db/schema";

export const PAGE_SIZE = 50;

export interface TransactionFilters {
  accountId?: number;
  /** numeric category id, or "none" for uncategorized */
  categoryId?: number | "none";
  spendingClass?: SpendingClass;
  from?: string;
  to?: string;
  q?: string;
  /** "yes" — inside a period that ties out; "no" — everything else */
  reconciled?: "yes" | "no";
  /**
   * An explicit set of rows, how the reconcile diagnoses hand you the exact
   * transactions they are about. Narrower than every other filter, so it is
   * applied alongside them rather than instead of them.
   */
  ids?: number[];
}

export function parseTransactionFilters(url: URL): TransactionFilters {
  const p = url.searchParams;
  const num = (key: string) => {
    const v = p.get(key);
    if (!v) return undefined;
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const category = p.get("category");
  return {
    accountId: num("account"),
    categoryId: category === "none" ? "none" : num("category"),
    spendingClass: (schema.SPENDING_CLASSES as readonly string[]).includes(
      p.get("class") ?? "",
    )
      ? (p.get("class") as SpendingClass)
      : undefined,
    from: /^\d{4}-\d{2}-\d{2}$/.test(p.get("from") ?? "")
      ? p.get("from")!
      : undefined,
    to: /^\d{4}-\d{2}-\d{2}$/.test(p.get("to") ?? "") ? p.get("to")! : undefined,
    q: p.get("q")?.trim() || undefined,
    reconciled:
      p.get("reconciled") === "yes"
        ? "yes"
        : p.get("reconciled") === "no"
          ? "no"
          : undefined,
    ids: idList(p.get("ids")),
  };
}

/** `?ids=12,13,88` — anything unparseable is dropped, an empty result ignored. */
function idList(raw: string | null): number[] | undefined {
  if (!raw) return undefined;
  const ids = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return ids.length > 0 ? ids : undefined;
}

/**
 * Turn the derived cleared periods into a SQL predicate, so the filter narrows
 * the query itself rather than the page — filtering after pagination would
 * hand back short pages and a cursor that skips rows.
 */
function reconciledCondition(
  windows: Map<number, ClearedWindow[]>,
  mode: "yes" | "no",
): SQL {
  const t = schema.transactions;
  const spans: SQL[] = [];
  for (const [accountId, list] of windows) {
    for (const w of list) {
      if (!w.reconciles) continue;
      spans.push(
        and(
          eq(t.accountId, accountId),
          sql`${t.date} > ${w.fromDate}`,
          sql`${t.date} <= ${w.toDate}`,
        )!,
      );
    }
  }
  // Nothing reconciles yet: "yes" matches no row, "no" matches every row.
  if (spans.length === 0) return mode === "yes" ? sql`0 = 1` : sql`1 = 1`;
  const inAny = or(...spans)!;
  return mode === "yes" ? inAny : not(inAny);
}

function filterConditions(f: TransactionFilters): SQL[] {
  const t = schema.transactions;
  const conds: SQL[] = [];
  if (f.ids) conds.push(inArray(t.id, f.ids));
  if (f.accountId) conds.push(eq(t.accountId, f.accountId));
  if (f.categoryId === "none") conds.push(isNull(t.categoryId));
  else if (f.categoryId) conds.push(eq(t.categoryId, f.categoryId));
  if (f.spendingClass)
    conds.push(
      sql`${t.categoryId} in (select id from categories where spending_class = ${f.spendingClass})`,
    );
  if (f.from) conds.push(sql`${t.date} >= ${f.from}`);
  if (f.to) conds.push(sql`${t.date} <= ${f.to}`);
  if (f.q) {
    const pattern = `%${f.q.replace(/[%_]/g, "")}%`;
    conds.push(
      or(like(t.description, pattern), like(t.merchant, pattern))!,
    );
  }
  return conds;
}

export interface Cursor {
  date: string;
  id: number;
}

export function parseCursor(raw: string | null): Cursor | null {
  if (!raw) return null;
  const idx = raw.lastIndexOf("~");
  if (idx === -1) return null;
  const date = raw.slice(0, idx);
  const id = Number(raw.slice(idx + 1));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(id)) return null;
  return { date, id };
}

export function serializeCursor(c: Cursor): string {
  return `${c.date}~${c.id}`;
}

export async function listTransactions(
  filters: TransactionFilters,
  cursor: Cursor | null,
  limit = PAGE_SIZE,
) {
  const t = schema.transactions;
  const conds = filterConditions(filters);
  // Needed for the per-row marker whether or not the filter is on, so it is
  // fetched once and used for both.
  const windows = await clearedWindows();
  if (filters.reconciled) {
    conds.push(reconciledCondition(windows, filters.reconciled));
  }
  if (cursor) {
    conds.push(
      or(
        lt(t.date, cursor.date),
        and(eq(t.date, cursor.date), lt(t.id, cursor.id)),
      )!,
    );
  }

  const rows = await db
    .select({
      id: t.id,
      date: t.date,
      amountCents: t.amountCents,
      description: t.description,
      merchant: t.merchant,
      notes: t.notes,
      categoryId: t.categoryId,
      categorySource: t.categorySource,
      transferPeerId: t.transferPeerId,
      transferPeerAccount: sql<string | null>`(
        select pa.name from transactions p
        join accounts pa on pa.id = p.account_id
        where p.id = ${t.transferPeerId}
      )`,
      accountId: t.accountId,
      accountName: schema.accounts.name,
      categoryName: schema.categories.name,
      spendingClass: schema.categories.spendingClass,
      splitCount: sql<number>`(
        select count(*) from transaction_splits s where s.transaction_id = ${t.id}
      )`,
    })
    .from(t)
    .leftJoin(schema.accounts, eq(t.accountId, schema.accounts.id))
    .leftJoin(schema.categories, eq(t.categoryId, schema.categories.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(t.date), desc(t.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    rows: page.map((r) => ({
      ...r,
      cleared: clearedStateFor(windows.get(r.accountId), r.date),
    })),
    nextCursor:
      hasMore && last ? serializeCursor({ date: last.date, id: last.id }) : null,
  };
}

export type TransactionListRow = Awaited<
  ReturnType<typeof listTransactions>
>["rows"][number];

export interface NeighborRow {
  id: number;
  date: string;
  merchant: string;
}

/**
 * The rows immediately above and below `current` in the register's filtered
 * order — what Previous / Next in the transaction window walk. The filters and
 * the `date desc, id desc` ordering have to match `listTransactions` exactly,
 * or walking the list would skip or repeat rows against what the register
 * underneath is showing.
 *
 * Position, not membership: the neighbours are keyed off the current row's
 * date and id rather than off it still matching the filters. Filing a category
 * while filtered to Uncategorized drops the row out of the set, and Next still
 * has to move on from where that row sat.
 *
 * Pass `windows` when the caller already has them — the reconciled filter needs
 * them and they aren't cheap to derive twice.
 */
export async function neighborTransactions(
  filters: TransactionFilters,
  current: { date: string; id: number },
  windows?: Map<number, ClearedWindow[]>,
): Promise<{ previous: NeighborRow | null; next: NeighborRow | null }> {
  const t = schema.transactions;
  const conds = filterConditions(filters);
  if (filters.reconciled) {
    conds.push(
      reconciledCondition(windows ?? (await clearedWindows()), filters.reconciled),
    );
  }

  // "next" is further down the list (older), "previous" further up (newer).
  const pick = async (direction: "previous" | "next") => {
    const older = direction === "next";
    const beyond = older
      ? or(
          lt(t.date, current.date),
          and(eq(t.date, current.date), lt(t.id, current.id)),
        )!
      : or(
          gt(t.date, current.date),
          and(eq(t.date, current.date), gt(t.id, current.id)),
        )!;
    const [row] = await db
      .select({ id: t.id, date: t.date, merchant: t.merchant })
      .from(t)
      .where(and(...conds, beyond))
      .orderBy(...(older ? [desc(t.date), desc(t.id)] : [asc(t.date), asc(t.id)]))
      .limit(1);
    return row ?? null;
  };

  const [previous, next] = await Promise.all([pick("previous"), pick("next")]);
  return { previous, next };
}

/**
 * The register filters that frame what an import just added. The account only
 * survives when the session touched exactly one, since the register filters on
 * a single id; the date span always does.
 */
async function importedRegisterFilters(batchIds: number[]) {
  if (batchIds.length === 0) return null;
  const t = schema.transactions;
  const rows = await db
    .select({
      accountId: t.accountId,
      from: sql<string>`min(${t.date})`,
      to: sql<string>`max(${t.date})`,
    })
    .from(t)
    .where(inArray(t.importBatchId, batchIds))
    .groupBy(t.accountId);
  if (rows.length === 0) return null;
  return {
    accountId: rows.length === 1 ? rows[0].accountId : null,
    from: rows.reduce((min, r) => (r.from < min ? r.from : min), rows[0].from),
    to: rows.reduce((max, r) => (r.to > max ? r.to : max), rows[0].to),
  };
}

/**
 * Where a commit lands: the register, filtered to the account and dates the
 * import just touched and narrowed to what still has no category — the work
 * the old post-import screen existed to do, done in the place that already
 * knows how to do it.
 *
 * The commit tally rides along because it only exists in memory at this point
 * (per-batch `statsJson` doesn't carry the session-wide transfer count), which
 * is also why a revisit of the URL simply shows no banner.
 */
export async function importedRegisterSearch(
  batchIds: number[],
  stats: {
    inserted: number;
    balancesRecorded: number;
    skipped: number;
    transfersLinked: number;
  },
): Promise<string> {
  const params = new URLSearchParams({
    added: String(stats.inserted),
    balances: String(stats.balancesRecorded),
    skipped: String(stats.skipped),
    transfers: String(stats.transfersLinked),
  });
  const filters = await importedRegisterFilters(batchIds);
  if (filters) {
    if (filters.accountId) params.set("account", String(filters.accountId));
    params.set("from", filters.from);
    params.set("to", filters.to);
    params.set("category", "none");
  }
  return params.toString();
}

// --- dashboard aggregates ---
// "Effective" rows: splits replace their parent transaction so category/class
// aggregates honor item-level splits.
const EFFECTIVE_CTE = sql`
  with effective as (
    select t.date as date, s.amount_cents as amount_cents, s.category_id as category_id,
           t.is_one_time as is_one_time
    from transaction_splits s
    join transactions t on t.id = s.transaction_id
    union all
    select t.date, t.amount_cents, t.category_id, t.is_one_time
    from transactions t
    where not exists (select 1 from transaction_splits s where s.transaction_id = t.id)
  )
`;

export interface MonthClassRow {
  month: string;
  spendingClass: SpendingClass | null;
  totalCents: number;
}

/** Spending per month per class (negative amounts only, transfers excluded,
 *  uncategorized spend included as class null). */
export async function spendByMonthAndClass(
  fromDate: string,
  toDate: string,
): Promise<MonthClassRow[]> {
  const rows = await db.all<{
    month: string;
    spending_class: string | null;
    total: number;
  }>(sql`
    ${EFFECTIVE_CTE}
    select substr(e.date, 1, 7) as month,
           c.spending_class as spending_class,
           sum(e.amount_cents) as total
    from effective e
    left join categories c on c.id = e.category_id
    where e.date >= ${fromDate} and e.date <= ${toDate}
      and e.amount_cents < 0
      and (c.spending_class is null or c.spending_class in ('base', 'living', 'luxury'))
    group by month, spending_class
    order by month
  `);
  return rows.map((r) => ({
    month: r.month,
    spendingClass: (r.spending_class ?? null) as SpendingClass | null,
    totalCents: r.total,
  }));
}

/** Income per month (positive amounts in income-class categories). */
export async function incomeByMonth(
  fromDate: string,
  toDate: string,
): Promise<{ month: string; totalCents: number }[]> {
  const rows = await db.all<{ month: string; total: number }>(sql`
    ${EFFECTIVE_CTE}
    select substr(e.date, 1, 7) as month, sum(e.amount_cents) as total
    from effective e
    join categories c on c.id = e.category_id
    where e.date >= ${fromDate} and e.date <= ${toDate}
      and e.amount_cents > 0 and c.spending_class = 'income'
    group by month
    order by month
  `);
  return rows.map((r) => ({ month: r.month, totalCents: r.total }));
}

/** Top spending categories over a range (splits honored, transfers/income excluded). */
export async function topCategories(fromDate: string, toDate: string, limit = 8) {
  const rows = await db.all<{
    id: number | null;
    name: string | null;
    spending_class: string | null;
    total: number;
  }>(sql`
    ${EFFECTIVE_CTE}
    select c.id as id, c.name as name, c.spending_class as spending_class,
           sum(e.amount_cents) as total
    from effective e
    left join categories c on c.id = e.category_id
    where e.date >= ${fromDate} and e.date <= ${toDate}
      and e.amount_cents < 0
      and (c.spending_class is null or c.spending_class in ('base', 'living', 'luxury'))
    group by c.id
    order by total asc
    limit ${limit}
  `);
  return rows.map((r) => ({
    categoryId: r.id,
    name: r.name ?? "Uncategorized",
    spendingClass: (r.spending_class ?? null) as SpendingClass | null,
    totalCents: r.total,
  }));
}

export interface NetSavingsRow {
  month: string;
  /** Recurring income, net of reversals. One-time rows excluded. */
  incomeCents: number;
  /** Recurring consumption, net of refunds, as a positive magnitude. */
  consumptionCents: number;
  /** `incomeCents - consumptionCents`. The ongoing monthly surplus. */
  netCents: number;
  /** The one-time rows held out of the two figures above, for display beside them. */
  oneTimeIncomeCents: number;
  oneTimeConsumptionCents: number;
  /** Flow this month that no figure above can account for — see `netSavingsByMonth`. */
  uncategorizedCents: number;
  uncategorizedRows: number;
  /** Outflows sitting in an income category — always a misfiling. */
  negativeIncomeCents: number;
  negativeIncomeRows: number;
}

/**
 * Monthly net savings on the *income minus consumption* definition: what the
 * household earns on an ongoing basis, less what it consumes on an ongoing
 * basis. Transfer-class rows are absent from both sides by construction — money
 * moved between the household's own accounts is neither.
 *
 * **One-time rows are excluded from both sides, not just from spending.** A
 * renovation deflates the baseline and a brokerage withdrawal booked as income
 * inflates it; either one makes next month's projection wrong. They come back
 * as `oneTimeIncomeCents` / `oneTimeConsumptionCents` so a month still shows
 * what actually happened alongside what is worth extrapolating.
 *
 * **Uncategorized rows are reported, never assumed.** `spendByMonthAndClass`
 * folds them into spend, which is right for a "where did it go" chart and wrong
 * here: an unfiled credit-card payment is not consumption, and counting it as
 * such double-counts the purchases it settles. Leaving them out silently would
 * be worse — it flatters a month for being unfiled — so the volume and row
 * count ride along and the caller is expected to show them.
 *
 * **Both sides are net sums, so a refund reduces consumption** rather than
 * being dropped for having the wrong sign. `spendByMonthAndClass` takes only
 * negatives and therefore overstates spending by every return — fine for a
 * "where did it go" chart, wrong for a baseline somebody plans against.
 *
 * `negativeIncome*` counts the one direction that netting cannot excuse: an
 * outflow in an income-class category. A refund in a spending category is
 * ordinary and nets away silently; money *leaving* under an income heading is
 * always a misfiling, and it hides well — a six-figure tax payment booked as
 * income quietly cancels most of a month's real income instead of appearing
 * anywhere as spending.
 */
export async function netSavingsByMonth(
  fromDate: string,
  toDate: string,
): Promise<NetSavingsRow[]> {
  const spendClasses = sql`('base', 'living', 'luxury')`;
  const isSpend = sql`c.spending_class in ${spendClasses}`;
  const isIncome = sql`c.spending_class = 'income'`;

  const rows = await db.all<{
    month: string;
    income: number;
    consumption: number;
    one_time_income: number;
    one_time_consumption: number;
    uncategorized: number;
    uncategorized_rows: number;
    negative_income: number;
    negative_income_rows: number;
  }>(sql`
    ${EFFECTIVE_CTE}
    select substr(e.date, 1, 7) as month,
      sum(case when ${isIncome} and e.is_one_time = 0 then e.amount_cents else 0 end) as income,
      sum(case when ${isSpend} and e.is_one_time = 0 then -e.amount_cents else 0 end) as consumption,
      sum(case when ${isIncome} and e.is_one_time = 1 then e.amount_cents else 0 end) as one_time_income,
      sum(case when ${isSpend} and e.is_one_time = 1 then -e.amount_cents else 0 end) as one_time_consumption,
      sum(case when e.category_id is null then abs(e.amount_cents) else 0 end) as uncategorized,
      sum(case when e.category_id is null then 1 else 0 end) as uncategorized_rows,
      sum(case when ${isIncome} and e.amount_cents < 0 then -e.amount_cents else 0 end) as negative_income,
      sum(case when ${isIncome} and e.amount_cents < 0 then 1 else 0 end) as negative_income_rows
    from effective e
    left join categories c on c.id = e.category_id
    where e.date >= ${fromDate} and e.date <= ${toDate}
    group by month
    order by month
  `);

  return rows.map((r) => ({
    month: r.month,
    incomeCents: r.income,
    consumptionCents: r.consumption,
    netCents: r.income - r.consumption,
    oneTimeIncomeCents: r.one_time_income,
    oneTimeConsumptionCents: r.one_time_consumption,
    uncategorizedCents: r.uncategorized,
    uncategorizedRows: r.uncategorized_rows,
    negativeIncomeCents: r.negative_income,
    negativeIncomeRows: r.negative_income_rows,
  }));
}

/** Balance snapshot series for all balance-kind accounts. */
export async function balanceTrends() {
  const rows = await db
    .select({
      accountId: schema.balanceSnapshots.accountId,
      accountName: schema.accounts.name,
      date: schema.balanceSnapshots.date,
      balanceCents: schema.balanceSnapshots.balanceCents,
    })
    .from(schema.balanceSnapshots)
    .innerJoin(
      schema.accounts,
      eq(schema.balanceSnapshots.accountId, schema.accounts.id),
    )
    .orderBy(schema.balanceSnapshots.accountId, schema.balanceSnapshots.date);

  const series = new Map<
    number,
    { accountId: number; accountName: string; points: { date: string; balanceCents: number }[] }
  >();
  for (const r of rows) {
    if (!series.has(r.accountId)) {
      series.set(r.accountId, {
        accountId: r.accountId,
        accountName: r.accountName,
        points: [],
      });
    }
    series.get(r.accountId)!.points.push({ date: r.date, balanceCents: r.balanceCents });
  }
  return [...series.values()];
}
