import { z } from "zod";

/**
 * The AI categorize pass's prompt and response shape, kept apart from
 * `categorize.ts` because that module opens the database on import. This one
 * imports nothing but zod, so `scripts/test-categorize.ts` can put the exact
 * prompt the app sends in front of a model without touching the ledger.
 */

export const AssignmentsSchema = z.object({
  assignments: z.array(
    z.object({
      id: z.number(),
      /** null when no listed category fits */
      categoryId: z.number().nullable(),
      /**
       * The balance-only account this row's money went to or came from, when
       * it is one of the listed ones. Null for everything else — which is
       * almost every row. Nullable but never optional: strict JSON-schema mode
       * requires every property, so an optional field is a 400 from the
       * provider rather than a field the model may omit.
       */
      transferAccountId: z.number().nullable(),
      confidence: z.number(),
    }),
  ),
});

export interface CategorizePromptLists {
  /** One `- <institution> <name>` line per account, or "- (none on file)". */
  ownAccountList: string;
  /** One `<id>: <institution> <name> (<type>)` line per active balance-only account; "" when there are none. */
  balanceAccountList: string;
  /** One `<id>: <name> (<spending class>)` line per selectable category. */
  categoryList: string;
}

export function categorizeSystemPrompt({
  ownAccountList,
  balanceAccountList,
  categoryList,
}: CategorizePromptLists): string {
  return `You categorize household financial transactions. Assign each transaction the best-fitting category id from the list, with a confidence between 0 and 1. Use null for categoryId when nothing fits well. Amounts are integer cents; negative = spending, positive = income. Consider the merchant name primarily.

Money moved between two of the household's OWN accounts — the ones listed below, and only those — is a TRANSFER, not income or spending. Credit card payments, "PAYMENT THANK YOU", and bank-to-bank movements between those accounts must get a transfer-class category, never an income or spending one.

The word "transfer" in a description does NOT by itself make something a transfer. Money arriving from an outside party is INCOME even when the bank calls it a transfer — a distribution, dividend or draw from a business the household owns, a client payment, or a person sending money. Only treat "TRANSFER FROM/TO <name>" as a transfer when <name> is one of the household's own accounts below. When it is an inbound deposit from a business entity, prefer the most specific income category that fits the memo (a dividend or shareholder distribution, a tax distribution, payroll) over a generic one.

The household's own accounts:
${ownAccountList}
${
  balanceAccountList
    ? `
Some of those accounts are tracked by balance only and keep no transaction list of their own — a retirement plan, a brokerage, a mortgage. When a transaction is money moving into or out of one of THESE accounts specifically (a 401k deferral, a brokerage contribution or withdrawal, a mortgage or loan payment), set transferAccountId to its id below. Leave transferAccountId null in every other case, including ordinary purchases, fees charged by that institution, and movement between two accounts that both keep transaction lists.

Balance-only accounts:
${balanceAccountList}
`
    : ""
}
Categories:
${categoryList}`;
}
