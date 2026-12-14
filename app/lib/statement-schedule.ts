import { addDays, addMonths, monthEnd, monthOf, todayISO } from "~/lib/dates";

/**
 * When an account's statement closes, as a day of the month.
 *
 * Stored on `accounts.statementDay` as 1–31 and **clamped to the month's last
 * day**, so 31 is how "the last day of the month" is spelled — a card that
 * closes on the 31st and one that closes at month end are the same schedule,
 * and February settles the question either way. A 30 means the 30th, which in
 * February is the 28th for the same reason.
 */
export const MONTH_END_DAY = 31;

export function isStatementDay(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 31;
}

/** The date a `day` cycle closes in a given "YYYY-MM" month. */
export function closeDateFor(month: string, day: number): string {
  const end = monthEnd(month);
  return day >= Number(end.slice(8)) ? end : `${month}-${String(day).padStart(2, "0")}`;
}

/**
 * The close day an account's own history implies, or null when it has none.
 *
 * **Month end is tested before the mode**, because a month-end account's dates
 * are 31/30/28 and no single day is a majority of them. Everything else takes
 * the modal day, highest wins a tie: a statement that prints no period at all
 * gets its `periodEnd` from its last transaction (see `pdf.ts`), which lands on
 * or *before* the true close and never after it — Amex closes on the 7th and
 * the nine statements on file read 7, 7, 4, 6, 6, 7, 5, 7, 7.
 */
export function inferStatementDay(dates: string[]): number | null {
  const clean = dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (clean.length === 0) return null;
  if (clean.every((d) => d === monthEnd(monthOf(d)))) return MONTH_END_DAY;

  const counts = new Map<number, number>();
  for (const d of clean) {
    const day = Number(d.slice(8));
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  let best = 0;
  let bestCount = 0;
  for (const [day, count] of counts) {
    if (count > bestCount || (count === bestCount && day > best)) {
      best = day;
      bestCount = count;
    }
  }
  return best || null;
}

/** "the last day of the month" / "around the 7th" — how the day reads in copy. */
export function describeStatementDay(day: number): string {
  if (day >= MONTH_END_DAY) return "the last day of the month";
  const n = day % 100;
  const suffix =
    n >= 11 && n <= 13 ? "th" : ["th", "st", "nd", "rd"][day % 10] ?? "th";
  return `the ${day}${suffix}`;
}

/**
 * Half a cycle. A period end is only evidence of *which* close it was, not of
 * the exact day — so a statement already in hand has to be recognised as the
 * one that closed "around then" rather than on the nose, or an Amex whose
 * `periodEnd` reads the 5th gets asked for again two days later.
 */
const COVERED_SLACK_DAYS = 14;

export interface ExpectedClose {
  /** "YYYY-MM" — the cycle, which is how a statement is filed and named. */
  month: string;
  /** The date that cycle closes. */
  closeDate: string;
}

/**
 * The statements an account should have but doesn't, oldest first.
 *
 * `lastCovered` is the newest period end already on file. With none — an
 * account whose day was set by hand before its first import — only the most
 * recent closed cycle is offered, because "every statement since the account
 * was opened" is a backfill nobody asked for and the app has no way to bound.
 */
export function missingCloses(
  day: number,
  lastCovered: string | null,
  through: string = todayISO(),
): ExpectedClose[] {
  const closeIn = (month: string): ExpectedClose => ({
    month,
    closeDate: closeDateFor(month, day),
  });

  if (!lastCovered) {
    const latest = closeIn(monthOf(through));
    return [latest.closeDate <= through ? latest : closeIn(addMonths(monthOf(through), -1))];
  }

  const after = addDays(lastCovered, COVERED_SLACK_DAYS);
  const out: ExpectedClose[] = [];
  let month = monthOf(lastCovered);
  // Two years of gap is already a story about something other than a missing
  // statement, and an unbounded loop on a stale `lastCovered` is not a list
  // anybody reads.
  for (let i = 0; i <= 24 && month <= monthOf(through); i++) {
    const close = closeIn(month);
    if (close.closeDate > after && close.closeDate <= through) out.push(close);
    month = addMonths(month, 1);
  }
  return out;
}

