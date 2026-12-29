import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { addDays } from "~/lib/dates";

/**
 * The statement's text layer, as a second witness.
 *
 * AI extraction of a statement fails in ways no prompt can fix: it miscounts
 * walls of near-identical lines (forty equal dispute credits, dozens of $0.05
 * reward-clawback sub-lines), and on statements that print every amount
 * unsigned in Deposits/Withdrawals columns it loses track of which column a
 * figure sat in — differently on every run. A digital statement, though,
 * carries a text layer that can be parsed deterministically — and the parse
 * can be *proved* right or discarded, because the printed opening and closing
 * balances say precisely what every line must sum to.
 *
 * That proof is the whole contract here: the audit returns rows only when
 * they tie out to the printed movement exactly, and null for anything else —
 * a scanned PDF with no text, a layout the parser does not recognise, a parse
 * that sums wrong. The caller swaps the audited rows in on success and keeps
 * the AI's result (and its hold) otherwise, so this pass can only ever turn a
 * held statement into a clean one, never the reverse.
 */

interface TextItem {
  x: number;
  width: number;
  str: string;
}

/** Every page's text as visual lines, each line its x-ordered items. */
async function pdfTextItemLines(buffer: Buffer): Promise<TextItem[][][]> {
  const task = getDocument({
    data: new Uint8Array(buffer),
    disableFontFace: true,
    verbosity: 0,
  });
  const doc = await task.promise;
  try {
    const pages: TextItem[][][] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      // Group items into lines by their y position (PDF y grows upward, so
      // sort descending for reading order), then order by x within a line.
      // ±2 units of jitter absorbs items whose baselines don't quite agree.
      const byY = new Map<number, TextItem[]>();
      for (const item of content.items as {
        str?: string;
        width?: number;
        transform?: number[];
      }[]) {
        if (!item.str?.trim() || !item.transform) continue;
        const y = Math.round(item.transform[5]);
        let line = byY.get(y);
        if (!line) {
          for (const [yy, l] of byY) {
            if (Math.abs(yy - y) <= 2) {
              line = l;
              break;
            }
          }
        }
        if (!line) {
          line = [];
          byY.set(y, line);
        }
        line.push({ x: item.transform[4], width: item.width ?? 0, str: item.str });
      }
      pages.push(
        [...byY.entries()]
          .sort((a, b) => b[0] - a[0])
          .map(([, items]) => items.sort((a, b) => a.x - b.x)),
      );
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

const joinLine = (items: TextItem[]) =>
  items
    .map((i) => i.str)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

export interface AuditedRow {
  date: string;
  description: string;
  /** Decimal string in the same sign terms the caller's `expectedCents` used. */
  amount: string;
}

export interface AuditedStatement {
  transactions: AuditedRow[];
  /** Deterministically read from the closing date and billing-cycle length. */
  period: { start: string; end: string } | null;
  /** Printed terms, before the caller translates liability signs. */
  balances: { opening: string; closing: string } | null;
}

// Card statements use both leading and trailing minus signs. Robinhood, for
// example, prints a payment as `1,071.54-` rather than `-1,071.54`.
const MONEY = /-?\$?[\d,]+\.\d{2}-?/;
const MONEY_ALL = new RegExp(MONEY.source, "g");
const centsOf = (s: string) => {
  const text = s.trim();
  const negative = text.startsWith("-") || text.endsWith("-");
  const cents = Math.round(parseFloat(text.replace(/[-$,]/g, "")) * 100);
  return negative ? -cents : cents;
};
const asAmount = (cents: number) => (cents / 100).toFixed(2);

/** `("6", "19", "2026")` -> `"2026-06-19"`, or null if that is not a real day. */
function isoFromMdy(month: string, day: string, year: string): string | null {
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (
    Number.isNaN(parsed.valueOf()) ||
    parsed.getUTCFullYear() !== Number(year) ||
    parsed.getUTCMonth() + 1 !== Number(month) ||
    parsed.getUTCDate() !== Number(day)
  ) {
    return null;
  }
  return iso;
}

/**
 * Parse the statement's transaction lines out of its text layer and return
 * them only if they account for the printed balance movement exactly.
 *
 * Two layouts are understood, and exactness decides which — or neither — fits:
 *
 * - **Signed** (card statements): a transaction is a line starting with a date
 *   and ending with a signed amount; an undated "… Adjustment" sub-line
 *   beneath one is that row's reward clawback, at most one per parent, since a
 *   return earns exactly one. `expectedCents` and the returned amounts are in
 *   the statement's own printed terms — the caller owns the translation to
 *   household signs, exactly as it does for the AI's rows.
 *
 * - **Servicer** (mortgage/HELOC billing statements): tried when the signed
 *   reader declines. Unsigned amounts in a six-column allocation table that
 *   reprints a payment as its own allocation, and a finance charge that is
 *   never a line at all. Proved bucket-by-bucket against the summary block —
 *   see `auditServicer`.
 *
 * - **Columnar** (bank statements): every amount prints unsigned and the sign
 *   is geometry — which header (Deposits/Additions, Withdrawals/Subtractions)
 *   the figure right-aligns under, with a running-balance column to ignore.
 *   Amounts are classified by nearest right edge. `expectedCents` is already
 *   household (deposits positive), so the rows come back that way.
 *
 * A wrong parse cannot sum to the right total by accident at cent precision,
 * which is what makes the narrowness of both models safe.
 */
export async function auditTransactionsFromText(
  buffer: Buffer,
  expectedCents: number | null,
  opts: { layout: "signed" | "columnar"; period?: { start: string | null; end: string | null } },
): Promise<AuditedStatement | null> {
  let pages: TextItem[][][];
  try {
    pages = await pdfTextItemLines(buffer);
  } catch {
    return null; // no text layer, or a PDF pdfjs cannot open — nothing to audit
  }
  const printedPeriod = statementPeriodFromText(pages);
  const printedBalances = statementBalancesFromText(pages);
  const expected = printedBalances
    ? centsOf(printedBalances.closing) - centsOf(printedBalances.opening)
    : expectedCents;
  if (expected == null) return null;
  // Both liability readers are all-or-nothing, so trying the second when the
  // first declines costs nothing and needs no new `layout` value — the caller
  // picks by account type and has no way to know a servicer statement arrived.
  const transactions =
    opts.layout === "signed"
      ? (auditSigned(pages, expected, printedPeriod ?? opts.period) ??
        auditServicer(pages, expected, printedPeriod ?? opts.period))
      : auditColumnar(pages, expected, opts.period);
  if (!transactions) return null;
  return { transactions, period: printedPeriod, balances: printedBalances };
}

/**
 * The cycle a mortgage/HELOC servicer prints over its activity table, read
 * deterministically, or null for any other layout. `extractFromPdf` prefers it
 * to the model's reading of the same heading, which has come back a day off
 * in both directions on one month's statements.
 */
export async function servicerPeriodFromText(
  buffer: Buffer,
): Promise<{ start: string; end: string } | null> {
  try {
    const period = statementPeriodFromText(await pdfTextItemLines(buffer));
    return period?.servicer ? { start: period.start, end: period.end } : null;
  } catch {
    return null;
  }
}

/**
 * The printed opening and closing balances alone, for a caller that only needs
 * the figures rather than a proved set of rows.
 *
 * The audit above is all-or-nothing by design — rows it cannot prove are worth
 * nothing — but the account-summary figures stand on their own: they are read
 * off two labelled lines, not reconstructed. That matters because AI extraction
 * drops a balance it has nowhere to date (American Express prints "Previous
 * Balance" undated, with no statement period on the page), and a statement that
 * arrives with only a closing figure is one nothing downstream can check: the
 * tie-out in `finalize` needs both ends, and without an opening anchor the
 * clamp has no boundary, so the first day's rows fall into the window belonging
 * to the statement before. Recovering the figure here costs a local parse and
 * no API call, and it is exact where the model was merely unlucky.
 *
 * Returns null for a scanned PDF, or one that labels its summary differently.
 */
export async function balancesFromText(
  buffer: Buffer,
): Promise<{ opening: string; closing: string } | null> {
  try {
    return statementBalancesFromText(await pdfTextItemLines(buffer));
  } catch {
    return null;
  }
}

/** The two account-summary figures that make a transaction audit provable. */
function statementBalancesFromText(
  pages: TextItem[][][],
): { opening: string; closing: string } | null {
  const lines = pages.flatMap((page) => page.map(joinLine));
  const money = `(${MONEY.source})`;
  // The colon is optional because issuers disagree: a card prints "Previous
  // Balance $1,234.56", a mortgage servicer "Previous Balance: $123,456.78".
  const opening = lines
    .map((line) => line.match(new RegExp(`\\bprevious balance\\b:?\\s+${money}`, "i")))
    .find(Boolean)?.[1];
  const closing = lines
    .map((line) => line.match(new RegExp(`(?:^|\\s)=?\\s*new balance\\b:?\\s+${money}`, "i")))
    .find(Boolean)?.[1];
  if (!opening || !closing) return null;
  return { opening: asAmount(centsOf(opening)), closing: asAmount(centsOf(closing)) };
}

/**
 * Some issuers print only a closing date, not a `start - end` range. The cycle
 * length makes the missing start deterministic: a 31-day cycle closing Mar 20
 * begins Feb 18. This also supplies the year for year-less transaction tables.
 */
function statementPeriodFromText(
  pages: TextItem[][][],
): { start: string; end: string; servicer?: true } | null {
  const lines = pages.flatMap((page) => page.map(joinLine));

  // A mortgage/HELOC servicer prints the cycle only as the heading of its
  // activity table ("TRANSACTION ACTIVITY FROM 06/19/2026 THROUGH 07/20/2026")
  // and nowhere else on the page, so this is the only reader that can see it.
  //
  // The FROM date is the *previous* statement's closing date, not the first
  // day of new activity: BMO closed 10/20 and 11/20, and headed the next two
  // cycles "FROM 10/20" and "FROM 11/20". The cycle's finance charge posts on
  // that closing date, so it belongs to the statement before. Read as the
  // first day of activity, the opening anchor landed a day early (11/19),
  // the previous statement's 11/20 finance charge fell between that anchor
  // and the previous closing one, and the account reported a one-day gap the
  // size of a month's interest. So the period starts the day after FROM, and
  // the opening balance lands on FROM itself, beside the closing anchor it
  // repeats.
  const span = lines
    .map((line) =>
      line.match(
        /transaction activity from\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s+through\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/i,
      ),
    )
    .find(Boolean);
  if (span) {
    const from = isoFromMdy(span[1], span[2], span[3]);
    const end = isoFromMdy(span[4], span[5], span[6]);
    if (from && end && from < end) return { start: addDays(from, 1), end, servicer: true };
  }

  const closingLine = lines.find((line) => /statement closing date/i.test(line));
  const cycleLine = lines.find((line) => /days in billing cycle/i.test(line));
  const closing = closingLine?.match(
    /statement closing date\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/i,
  );
  const cycle = cycleLine?.match(/days in billing cycle\s+(\d{1,3})\b/i);
  if (!closing || !cycle) return null;

  const months = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ];
  const month = months.indexOf(closing[1].toLowerCase()) + 1;
  const days = Number(cycle[1]);
  if (month === 0 || !Number.isInteger(days) || days < 1 || days > 366) return null;

  const end = `${closing[3]}-${String(month).padStart(2, "0")}-${closing[2].padStart(2, "0")}`;
  const parsed = new Date(`${end}T00:00:00Z`);
  if (
    Number.isNaN(parsed.valueOf()) ||
    parsed.getUTCFullYear() !== Number(closing[3]) ||
    parsed.getUTCMonth() + 1 !== month ||
    parsed.getUTCDate() !== Number(closing[2])
  ) {
    return null;
  }
  return { start: addDays(end, -(days - 1)), end };
}

function auditSigned(
  pages: TextItem[][][],
  expectedCents: number,
  period?: { start: string | null; end: string | null } | null,
): AuditedRow[] | null {
  type Row = { date: string; description: string; cents: number; adjustment?: boolean };
  const rows: Row[] = [];
  let lastDated: Row | null = null;
  let inTransactions = false;

  // A year-less posting date belongs to the most recent occurrence on or
  // before the statement close. This handles a Dec -> Jan cycle without
  // guessing from the current calendar year.
  const datedFromPeriod = (month: string, day: string): string | null => {
    const boundary = period?.end ?? period?.start;
    if (!boundary) return null;
    let year = Number(boundary.slice(0, 4));
    const suffix = `${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    let date = `${year}-${suffix}`;
    if (date > boundary) date = `${--year}-${suffix}`;
    const parsed = new Date(`${date}T00:00:00Z`);
    if (
      Number.isNaN(parsed.valueOf()) ||
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() + 1 !== Number(month) ||
      parsed.getUTCDate() !== Number(day)
    ) {
      return null;
    }
    return date;
  };

  for (const page of pages) {
    for (const items of page) {
      const line = joinLine(items);
      if (/^transactions(?:\s+\(continued\))?\s*$/i.test(line)) {
        inTransactions = true;
        lastDated = null;
        continue;
      }
      if (/^total fees for this period\b|^interest charged\b/i.test(line)) {
        inTransactions = false;
        lastDated = null;
        continue;
      }

      const fullDate = line.match(/^(\d{2})\/(\d{2})\/(\d{2}(?:\d{2})?)\s+(.*)$/);
      const twoDates = inTransactions
        ? line.match(/^(\d{1,2})\/(\d{1,2})\s+(\d{1,2})\/(\d{1,2})\s+(.*)$/)
        : null;
      if (fullDate || twoDates) {
        const date = fullDate
          ? `${fullDate[3].length === 4 ? fullDate[3] : `20${fullDate[3]}`}-${fullDate[1]}-${fullDate[2]}`
          : datedFromPeriod(twoDates![3], twoDates![4]);
        let rest = fullDate?.[4] ?? twoDates![5];
        // Robinhood places a long reference number between the two dates and
        // the description. It identifies the row but is not merchant text.
        if (twoDates) rest = rest.replace(/^[A-Z0-9]{12,}\s+/, "");
        const amounts = rest.match(MONEY_ALL);
        if (!date || !amounts) {
          lastDated = null;
          continue;
        }
        const row: Row = {
          date,
          description: rest.replace(MONEY_ALL, "").replace(/\s+/g, " ").trim(),
          cents: centsOf(amounts[amounts.length - 1]),
        };
        rows.push(row);
        lastDated = row;
        continue;
      }
      if (/adjustment/i.test(line) && !/^total/i.test(line) && lastDated) {
        const amounts = line.match(MONEY_ALL);
        if (amounts) {
          rows.push({
            date: lastDated.date,
            description: line.replace(MONEY_ALL, "").replace(/\s+/g, " ").trim(),
            cents: centsOf(amounts[amounts.length - 1]),
            adjustment: true,
          });
          lastDated = null;
        }
      }
    }
  }

  // Two readings of the page, tried fullest-first: with the adjustment
  // sub-lines (they are genuine balance-affecting charges when present), and
  // without (a statement whose "adjustment" lines turn out to be informational
  // would only tie out this way).
  const datedOnly = rows.filter((r) => !r.adjustment);
  for (const candidate of [rows, datedOnly]) {
    const net = candidate.reduce((n, r) => n + r.cents, 0);
    if (candidate.length > 0 && net === expectedCents) {
      return candidate.map((r) => ({
        date: r.date,
        description: r.description,
        amount: asAmount(r.cents),
      }));
    }
  }
  return null;
}

/**
 * The activity table of a mortgage/HELOC servicer statement, proved against the
 * summary block that heads the same page.
 *
 * This layout defeats both readers above and the AI besides, in three ways at
 * once. Every figure prints unsigned, so direction lives in the description
 * ("PAYMENT", "LATE CHARGE") rather than on the page. Each row prints six money
 * columns — Transaction Amount, then how that amount was *allocated* across
 * Principal / Finance Charges / Escrow / Fees / Other — and a payment applied
 * wholly to interest is printed twice, once with the amount in the Transaction
 * column and again with it in the Finance Charges column and the Transaction
 * column zeroed. Those echoes are not transactions; taking them for rows
 * double-counts the payment. And the cycle's interest is never a line at all:
 * `(+)Finance Charges` appears only in the summary, so no reading of the table
 * alone can ever tie out. Measured on one BMO HELOC statement, AI extraction
 * produced seven rows whose net was off from the balance movement by thousands
 * of dollars — every payment sign-flipped, two of them counted twice, and the
 * whole cycle's interest missing.
 *
 * What makes the guessing safe is that the summary states the answer in three
 * parts, not one:
 *
 *     Previous Balance + Advances/Charges/Fees + Finance Charges
 *       - Payments/Credits = New Balance
 *
 * So the rows are classified by description and then *proved a bucket at a
 * time* — charges must total the printed charges, payments the printed
 * payments — before the usual net check runs at all. A net-only test would let
 * two compensating misreadings cancel, which is exactly the risk when the
 * direction of a row is inferred from its wording. The interest row is read off
 * its own labelled summary line and cross-checked against the periodic-rate
 * table that derives it, never taken as the residual needed to make the sum
 * work: a residual row would make the tie-out circular and this function would
 * cease to prove anything.
 *
 * Amounts come back in the statement's printed amount-owed terms, like
 * `auditSigned` — charges positive, payments negative — for `finalize` to flip.
 */

/** Transaction Amount, then the five allocation columns it is split across. */
const SERVICER_COLUMNS = 6;

/**
 * Rows whose wording means money came *off* what is owed.
 *
 * This is the parser's extension point, and it is fitted to a thin sample —
 * four payments and one fee on one month of one statement. A draw described as
 * "CREDIT LINE ADVANCE", or a bounced "PAYMENT REVERSAL", classifies backwards
 * here, and draws are the whole point of a line of credit, so this will happen.
 * The bucket proof is what makes that safe: a misclassified row puts the
 * charges and payments totals out against the summary, the audit declines, and
 * the statement is held with the AI's own result rather than filed wrong. So a
 * newly-held servicer statement is a missing keyword to add, not a broken
 * parser — check the two bucket totals against the summary block first.
 *
 * The keyword is anchored at its start only, never at its end. A servicer's
 * table cells reach the text layer as one run with no separator between them,
 * so a row's description arrives as "PAYMENTLATE CHARGE" — the payment cell
 * and the next column's wording glued together. A trailing `\b` finds no
 * boundary between the T and the L, so the payment read as a *charge* where the
 * summary printed charges of $0.00 and a payment of that exact amount; the
 * bucket proof did its job and declined, and a HELOC statement that is
 * perfectly legible was held every month. Leaving the end unanchored costs
 * nothing that matters: it only ever adds glued and suffixed forms of words
 * already listed, and any that classifies wrongly still has to get past the
 * two bucket totals.
 */
const SERVICER_CREDIT = /\b(payment|credit|refund|reversal|waiver|rebate)/i;

function auditServicer(
  pages: TextItem[][][],
  expectedCents: number,
  period?: { start: string | null; end: string | null } | null,
): AuditedRow[] | null {
  const summary = servicerSummary(pages);
  if (!summary) return null;

  const moneyToken = new RegExp(`^${MONEY.source}$`);
  const dateToken = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

  type Row = { date: string; description: string; cents: number };
  const rows: Row[] = [];
  let inActivity = false;

  for (const page of pages) {
    for (const items of page) {
      const line = joinLine(items);
      // "Transaction Activity … continues on second page" is a footer, not a
      // heading, hence `from`; the column header re-opens the table where it
      // carries on across a page break.
      if (/^transaction activity from\b/i.test(line) || /^line\s+process\s+description\b/i.test(line)) {
        inActivity = true;
        continue;
      }
      if (/^finance charges?\b.*periodic rates\b/i.test(line) || /^important messages\b/i.test(line)) {
        inActivity = false;
        continue;
      }
      if (!inActivity) continue;

      // Test each item on its own, anchored: an unanchored scan of the joined
      // line would find "0.02" inside the periodic table's "0.021233%".
      const amounts = items.filter((i) => moneyToken.test(i.str.trim()));
      if (amounts.length !== SERVICER_COLUMNS) continue;
      const dateIndex = items.findIndex((i) => dateToken.test(i.str.trim()));
      if (dateIndex < 0) continue;
      const [, month, day, year] = items[dateIndex].str.trim().match(dateToken)!;
      const date = isoFromMdy(month, day, year);
      if (!date) continue;

      // Items are x-sorted, so the six figures arrive in column order and the
      // description is whatever sits between the process date and the first.
      const signed = amounts.map((i) => centsOf(i.str.trim()));
      const transaction = Math.abs(signed[0]);
      const fees = Math.abs(signed[4]);
      // A row with no Transaction Amount whose allocation columns cancel moves
      // a figure from one column to another and changes nothing owed. BMO
      // prints its HELOC annual fee this way, once it has been folded into the
      // finance charge: Fees $75.00, Other -$75.00. Reading the Fees figure
      // alone counted it as a $75 row, and the "PAYMENT" glued onto its
      // description ("PAYMENTELOC ANNUAL FEE") made that row a payment, which
      // put the payments bucket $75 over the summary and held the statement.
      if (transaction === 0 && signed.slice(1).reduce((n, c) => n + c, 0) === 0) continue;
      const description = items
        .slice(dateIndex + 1, items.indexOf(amounts[0]))
        .map((i) => i.str)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      // A row carrying no Transaction Amount is either a fee (which prints in
      // the Fees column only) or the allocation echo of the row above it.
      const magnitude = transaction !== 0 ? transaction : fees;
      if (magnitude === 0) continue;
      rows.push({
        date,
        description,
        cents: SERVICER_CREDIT.test(description) ? -magnitude : magnitude,
      });
    }
  }
  // An empty activity table is a real reading only when the summary agrees
  // that nothing was charged or paid: BMO prints "NO TRANSACTION ACTIVITY" for
  // a month whose only movement is the finance charge, which is added below
  // from the summary like any other month's.
  if (rows.length === 0 && (summary.charges !== 0 || summary.payments !== 0)) return null;

  // The bucket proof. Each side must match the summary line that names it, so
  // a misread direction cannot be hidden by an equal error on the other side.
  const charged = rows.reduce((n, r) => (r.cents > 0 ? n + r.cents : n), 0);
  const paid = rows.reduce((n, r) => (r.cents < 0 ? n - r.cents : n), 0);
  if (charged !== summary.charges || paid !== summary.payments) return null;

  if (summary.finance !== 0) {
    // Read off `(+)Finance Charges`, and only accepted if the daily periodic
    // rate table that produces it agrees to the cent.
    const periodic = periodicFinanceCharges(pages);
    if (periodic != null && periodic !== summary.finance) return null;
    const date = period?.end ?? rows.map((r) => r.date).sort().at(-1);
    if (!date) return null;
    rows.push({ date, description: "FINANCE CHARGE", cents: summary.finance });
  }

  const net = rows.reduce((n, r) => n + r.cents, 0);
  if (net !== expectedCents) return null;
  return rows.map((r) => ({ date: r.date, description: r.description, amount: asAmount(r.cents) }));
}

/**
 * The five figures of the servicer summary block, returned only when its own
 * arithmetic closes — which is what licenses everything else read off it.
 * Buckets come back as magnitudes: their direction is printed in the label
 * ("(+)", "(-)"), not on the figure.
 */
function servicerSummary(pages: TextItem[][][]): {
  charges: number;
  finance: number;
  payments: number;
} | null {
  const moneyToken = new RegExp(`^${MONEY.source}$`);
  const labels: [string, RegExp][] = [
    ["previous", /^previous balance\b/i],
    ["charges", /^\(\+\)\s*advances\b/i],
    ["finance", /^\(\+\)\s*finance charges\b/i],
    ["payments", /^\(-\)\s*payments\b/i],
    ["closing", /^new balance\b/i],
  ];
  const found = new Map<string, number>();
  for (const page of pages) {
    for (const items of page) {
      const line = joinLine(items);
      for (const [key, re] of labels) {
        if (found.has(key) || !re.test(line)) continue;
        // The label can wrap ("(+)Advances,Charges,and Fees since last"), so
        // take the last figure on the line rather than the first.
        const amounts = items.filter((i) => moneyToken.test(i.str.trim()));
        if (amounts.length > 0) found.set(key, centsOf(amounts[amounts.length - 1].str.trim()));
      }
    }
  }
  if (labels.some(([key]) => !found.has(key))) return null;

  // Balances keep their printed sign (an overpaid line of credit really can
  // carry a credit balance); the three buckets are magnitudes.
  const previous = found.get("previous")!;
  const closing = found.get("closing")!;
  const charges = Math.abs(found.get("charges")!);
  const finance = Math.abs(found.get("finance")!);
  const payments = Math.abs(found.get("payments")!);
  if (previous + charges + finance - payments !== closing) return null;
  return { charges, finance, payments };
}

/**
 * The finance charge the statement derives from its daily periodic rates, as a
 * second witness to the summary figure. Null when the table is absent or
 * unreadable — the cross-check is then simply unavailable, not failed.
 */
function periodicFinanceCharges(pages: TextItem[][][]): number | null {
  const moneyToken = new RegExp(`^${MONEY.source}$`);
  const dateToken = /^\d{1,2}\/\d{1,2}\/\d{4}$/;
  let total: number | null = null;
  for (const page of pages) {
    for (const items of page) {
      const amounts = items.filter((i) => moneyToken.test(i.str.trim()));
      const line = joinLine(items);
      // A rate row by its shape: a daily balance and a charge, the two dates
      // spanning the sub-period, and the periodic rate that ties them.
      const isRateRow =
        amounts.length === 2 &&
        items.filter((i) => dateToken.test(i.str.trim())).length === 2 &&
        items.some((i) => /^\d+\.\d+%$/.test(i.str.trim()));
      const isAdjustment = /^interest adjustment\b/i.test(line) && amounts.length === 1;
      if (!isRateRow && !isAdjustment) continue;
      total = (total ?? 0) + centsOf(amounts[amounts.length - 1].str.trim());
    }
  }
  return total;
}

function auditColumnar(
  pages: TextItem[][][],
  expectedCents: number,
  period?: { start: string | null; end: string | null },
): AuditedRow[] | null {
  // The most recent header row naming the money columns governs the rows below
  // it; a repeated header on a later page just re-establishes the same edges.
  // Right edges are what align in a column of right-justified figures.
  let columns: { deposit: number; withdrawal: number; balance: number | null } | null = null;

  const startYear = Number(period?.start?.slice(0, 4)) || null;
  const endYear = Number(period?.end?.slice(0, 4)) || null;
  const startMonth = Number(period?.start?.slice(5, 7)) || null;
  const yearFor = (month: number): number | null => {
    if (startYear && endYear && startYear !== endYear) {
      return startMonth && month >= startMonth ? startYear : endYear;
    }
    return startYear ?? endYear;
  };

  const rows: AuditedRow[] = [];
  for (const page of pages) {
    for (const items of page) {
      const right = (i: TextItem) => i.x + i.width;
      const deposit = items.find((i) => /^deposits\b|^deposits\//i.test(i.str.trim()));
      const withdrawal = items.find((i) => /^withdrawals\b|^withdrawals\//i.test(i.str.trim()));
      if (deposit && withdrawal) {
        const balance = items.find((i) => /balance/i.test(i.str) || /^ending/i.test(i.str.trim()));
        columns = {
          deposit: right(deposit),
          withdrawal: right(withdrawal),
          balance: balance ? right(balance) : null,
        };
        continue;
      }
      if (!columns) continue;

      const line = joinLine(items);
      const dated = line.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}(?:\d{2})?))?\s/);
      if (!dated) continue;
      const [, mStr, dStr, yStr] = dated;
      const month = Number(mStr);
      const year = yStr ? (yStr.length === 4 ? Number(yStr) : 2000 + Number(yStr)) : yearFor(month);
      if (!year) continue;
      const date = `${year}-${String(month).padStart(2, "0")}-${dStr.padStart(2, "0")}`;

      let cents = 0;
      let sawAmount = false;
      const descParts: string[] = [];
      for (const item of items) {
        const token = item.str.trim();
        if (new RegExp(`^${MONEY.source}$`).test(token)) {
          // Which column is this figure in? The nearest right edge decides;
          // the running-balance column is recognised and skipped.
          const edges: [number, number | null][] = [
            [1, columns.deposit],
            [-1, columns.withdrawal],
            [0, columns.balance],
          ];
          let best: { sign: number; dist: number } | null = null;
          for (const [sign, edge] of edges) {
            if (edge == null) continue;
            const dist = Math.abs(right(item) - edge);
            if (!best || dist < best.dist) best = { sign, dist };
          }
          if (best && best.sign !== 0) {
            cents += best.sign * centsOf(token);
            sawAmount = true;
          }
          continue;
        }
        descParts.push(token);
      }
      if (!sawAmount) continue;
      rows.push({
        date,
        // The date itself leads the joined parts; drop it from the description.
        description: descParts.join(" ").replace(/^\S+\s*/, "").replace(/\s+/g, " ").trim(),
        amount: asAmount(cents),
      });
    }
  }

  const net = rows.reduce((n, r) => n + centsOf(r.amount), 0);
  return rows.length > 0 && net === expectedCents ? rows : null;
}
