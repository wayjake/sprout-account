import { useState } from "react";
import { Form, Link, useNavigation } from "react-router";
import { Button, Card, CardHeader, fileInputClass } from "~/components/ui";
import { formatDate, formatMonth } from "~/lib/dates";
import { describeStatementDay } from "~/lib/statement-schedule";
import type { StatementPlan, StatementPlanRow } from "~/.server/statements";
import type { ExpectedClose } from "~/lib/statement-schedule";

/** Marks this upload as the card's, so the page can tell the two forms apart. */
export const OUTSTANDING_MODE = "outstanding";

/**
 * The shopping list: which statements to download, from which account, for
 * which dates — the question you have to answer before a bulk run, and the one
 * thing the app already knows and used to keep to itself. Each one it names
 * takes the file you fetched for it, and Start runs the lot.
 *
 * **The slots are a checklist, not an assignment.** Every file goes through the
 * same identification the bulk run does, and lands on the account the statement
 * itself says it belongs to — which may not be the one whose slot you dropped
 * it in, and the statement is the one that can't be misremembered. What the
 * slot really buys is knowing *which* statement is still missing while you are
 * at the bank's website, and that nothing goes in twice.
 *
 * Accounts that are up to date are still named, in one line at the bottom.
 * "Nothing missing" is only reassuring when you can see what it was checked
 * against, and the empty list otherwise looks exactly like a broken one.
 */
export function StatementPlanCard({
  plan,
  error,
}: {
  plan: StatementPlan;
  error?: string;
}) {
  const behind = plan.rows.filter((r) => r.missing.length > 0);
  const current = plan.rows.filter((r) => r.statementDay != null && r.missing.length === 0);
  const unknown = plan.rows.filter((r) => r.statementDay == null);

  const navigation = useNavigation();
  const uploading =
    navigation.state === "submitting" &&
    navigation.formData?.get("mode") === OUTSTANDING_MODE;

  // Which slots are filled, keyed `accountId:closeDate` — stable across a
  // revalidation, so a rejected submit keeps both the inputs (uncontrolled and
  // never remounted) and the count that describes them.
  const [filled, setFilled] = useState<Record<string, string>>({});
  const chosen = Object.values(filled).filter(Boolean).length;

  return (
    <Card>
      <CardHeader title="Statements to grab">
        <span className="text-[11px] font-normal">
          {plan.missingCount === 0
            ? "nothing outstanding"
            : `${plan.missingCount} outstanding`}
        </span>
      </CardHeader>
      <div className="bg-ledger p-3 text-[12px]">
        {/* Stable region so a repeated failure still announces. */}
        <div role="alert">
          {error && (
            <p className="groove mb-2 bg-[#ffefef] px-3 py-1.5 text-[12px] font-bold text-negative">
              ⛔ {error}
            </p>
          )}
        </div>

        {behind.length === 0 ? (
          unknown.length === 0 && (
            <p className="text-gray-700">
              Every account is up to date as of {formatDate(plan.through)}.
            </p>
          )
        ) : (
          <Form method="post" encType="multipart/form-data">
            <input type="hidden" name="mode" value={OUTSTANDING_MODE} />
            {/* Committing is the ordinary outcome; creating an account is not.
                Every slot here belongs to an account that already exists, so a
                statement matching none of them is a surprise worth a question
                rather than a seventh Apple Card. An absent checkbox is how the
                action already reads "off", so autoCreate is simply not sent. */}
            <input type="hidden" name="autoCommit" value="on" />

            <ul className="space-y-2">
              {behind.map((row) => (
                <li key={row.accountId} className="groove bg-white px-2 py-1.5">
                  <p className="font-bold text-primary-900">{row.label}</p>
                  <p className="text-[11px] text-gray-600">
                    Closes {describeStatementDay(row.statementDay!)}
                    {row.lastCovered
                      ? ` · last one you have ends ${formatDate(row.lastCovered)}`
                      : " · nothing imported yet"}
                  </p>
                  <ul className="mt-1 space-y-1">
                    {row.missing.map((close) => (
                      <StatementSlot
                        key={close.closeDate}
                        row={row}
                        close={close}
                        onPick={(name) =>
                          setFilled((f) => ({
                            ...f,
                            [`${row.accountId}:${close.closeDate}`]: name,
                          }))
                        }
                      />
                    ))}
                  </ul>
                </li>
              ))}
            </ul>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={chosen === 0 || uploading}>
                {uploading
                  ? "Uploading…"
                  : chosen === 0
                    ? "Start"
                    : `Start with ${chosen} statement${chosen === 1 ? "" : "s"}`}
              </Button>
              <span className="text-[11px] text-gray-600">
                Each file is matched to an account by what is printed on it, not by the
                slot you put it in. One that matches nothing asks, rather than creating
                an account.
              </span>
            </div>
          </Form>
        )}

        {current.length > 0 && (
          <p className="mt-2 text-[11px] text-gray-600">
            Up to date: {current.map((r) => r.name).join(", ")}.
          </p>
        )}

        {unknown.length > 0 && (
          <p className="mt-2 text-[11px] text-gray-600">
            No close day yet for {unknown.map((r) => r.name).join(", ")} — import one
            statement and it is read off that, or{" "}
            <Link to="?pane=accounts" className="font-bold text-primary-700 underline">
              set it in Accounts
            </Link>
            .
          </p>
        )}
      </div>
    </Card>
  );
}

/**
 * One missing statement and somewhere to put it. Every slot posts under the
 * same `files` name, so the whole card arrives as one upload and the action
 * needs to know nothing about slots — an empty one submits a zero-byte file
 * that the existing size filter drops.
 */
function StatementSlot({
  row,
  close,
  onPick,
}: {
  row: StatementPlanRow;
  close: ExpectedClose;
  onPick: (filename: string) => void;
}) {
  const period = `${formatMonth(close.month)} · closes ${formatDate(close.closeDate).replace(
    `, ${close.month.slice(0, 4)}`,
    "",
  )}`;

  return (
    <li className="flex flex-wrap items-center gap-2">
      <span
        className="bevel-out bg-chrome px-1.5 py-[1px] text-[11px] whitespace-nowrap"
        title={`Statement closing ${formatDate(close.closeDate)}`}
      >
        {period}
      </span>
      <input
        type="file"
        name="files"
        accept="application/pdf,.pdf"
        aria-label={`${row.label} — statement for ${period}`}
        onChange={(e) => onPick(e.currentTarget.files?.[0]?.name ?? "")}
        className={`${fileInputClass} min-w-[12rem] flex-1`}
      />
    </li>
  );
}
