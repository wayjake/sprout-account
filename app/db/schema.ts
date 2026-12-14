import { relations, sql } from "drizzle-orm";
import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";

export const SPENDING_CLASSES = [
  "base",
  "living",
  "luxury",
  "income",
  "transfer",
] as const;
export type SpendingClass = (typeof SPENDING_CLASSES)[number];

export const ACCOUNT_KINDS = ["transaction", "balance"] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const ACCOUNT_TYPES = [
  "checking",
  "savings",
  "credit_card",
  "line_of_credit",
  "mortgage",
  "loan",
  "investment",
  "retirement",
  "other",
] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

const createdAt = () =>
  integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`);

export const accounts = sqliteTable("accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  institution: text("institution").notNull(),
  kind: text("kind", { enum: ACCOUNT_KINDS }).notNull(),
  accountType: text("account_type", { enum: ACCOUNT_TYPES }).notNull(),
  lastFour: text("last_four"),
  /**
   * The day of the month this account's statement closes, 1–31, clamped to the
   * month's last day — so 31 is how "month end" is spelled and February needs
   * no special case. Null until a statement has been imported or somebody sets
   * it, and every statement an account will ever have arrives on this cycle:
   * it is what lets the app say which statements are missing and for which
   * dates rather than leaving that to memory.
   */
  statementDay: integer("statement_day"),
  /**
   * Where `statementDay` came from. `observed` is inferred from the period ends
   * of the statements already on file and is recomputed as more arrive; `user`
   * was typed in and is never overwritten by that pass — a statement's period
   * end is only ever evidence, and a person who has the actual schedule in
   * front of them outranks it.
   */
  statementDaySource: text("statement_day_source", { enum: ["user", "observed"] }),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAt(),
});

export const categories = sqliteTable("categories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  spendingClass: text("spending_class", { enum: SPENDING_CLASSES }).notNull(),
  /**
   * Seeds `transactions.isOneTime` when a row lands in this category, for the
   * categories that are one-time by nature (a renovation, a vehicle purchase).
   * Only a *default* — the flag lives on the transaction, because one-time is a
   * property of the payment and not of the category: `Home Upgrades & Repairs`
   * holds a $100k kitchen and a $46 hardware run in the same breath.
   */
  defaultOneTime: integer("default_one_time", { mode: "boolean" })
    .notNull()
    .default(false),
  isArchived: integer("is_archived", { mode: "boolean" })
    .notNull()
    .default(false),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: createdAt(),
});

export const CATEGORY_SOURCES = ["user", "memory", "ai", "auto"] as const;
export type CategorySource = (typeof CATEGORY_SOURCES)[number];

export const transactions = sqliteTable(
  "transactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    /** ISO YYYY-MM-DD */
    date: text("date").notNull(),
    /** Signed cents, household perspective: spend negative, income positive */
    amountCents: integer("amount_cents").notNull(),
    /** Raw description from the statement */
    description: text("description").notNull(),
    /** Normalized merchant (see categorize.normalizeMerchant) */
    merchant: text("merchant").notNull(),
    categoryId: integer("category_id").references(() => categories.id),
    categorySource: text("category_source", { enum: CATEGORY_SOURCES }),
    /** The opposite leg when this row is one side of an internal transfer */
    transferPeerId: integer("transfer_peer_id").references(
      (): AnySQLiteColumn => transactions.id,
      { onDelete: "set null" },
    ),
    /**
     * The far side of a transfer when that account keeps no ledger of its own —
     * a contribution into a balance-only investment, or a payment against a
     * balance-only mortgage. `transferPeerId` pairs this row with another row;
     * this pairs it with an account, because no opposite row will ever exist.
     * Mutually exclusive with `transferPeerId`.
     */
    transferAccountId: integer("transfer_account_id").references(
      () => accounts.id,
    ),
    /**
     * Excluded from the ongoing-cashflow baseline: a house renovation, a
     * vehicle purchase, a lump-sum tax bill — money that moved once and says
     * nothing about next month.
     *
     * **Orthogonal to `spendingClass`, and that is the whole point.** A $100k
     * kitchen is `living` and a windfall is `income`; both are one-time. There
     * is no set of categories that expresses both axes without doubling the
     * category list, which is why this is a column and not a class.
     *
     * **It applies to income as much as to spending.** A brokerage withdrawal
     * booked as income inflates the baseline exactly as a renovation deflates
     * it, so `netSavingsByMonth` drops flagged rows from *both* sides. A row
     * can be one-time and still be miscategorized — the flag says "don't
     * extrapolate from this", not "this is filed correctly".
     */
    isOneTime: integer("is_one_time", { mode: "boolean" })
      .notNull()
      .default(false),
    notes: text("notes"),
    importBatchId: integer("import_batch_id").references(
      () => importBatches.id,
    ),
    dedupeHash: text("dedupe_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("txn_account_dedupe_idx").on(t.accountId, t.dedupeHash),
    index("txn_date_id_idx").on(t.date, t.id),
    /**
     * The account-scoped workhorse: the register's `account=` filter, the
     * statement match window, soft-duplicate detection, and the per-account
     * activity sums.
     *
     * `id` sits third so `order by date desc, id desc` — the register's
     * ordering, and `neighborTransactions`' — stays index-ordered; putting
     * `amountCents` there instead costs a temp b-tree sort on every filtered
     * page. `amountCents` last makes the index *cover* `clearedWindows`'
     * per-day sums, which the register runs on every page load and every
     * transaction-detail hit: measured at 50k rows, that is 24ms → 5.6ms.
     */
    index("txn_account_date_amount_idx").on(
      t.accountId,
      t.date,
      t.id,
      t.amountCents,
    ),
    index("txn_category_idx").on(t.categoryId),
    index("txn_merchant_idx").on(t.merchant),
    index("txn_transfer_peer_idx").on(t.transferPeerId),
    /**
     * Both halves of the far-side-account link: `reconcileAccounts` reading a
     * balance account's contributions, and `accountLinkCandidates` asking what
     * a merchant in an account has been pointed at before.
     *
     * **The partial clause is load-bearing.** Almost every row has a null
     * `transferAccountId`, and a full index of mostly-null entries looks
     * expensive enough that the planner falls back to scanning the table —
     * measured, the same query is 0.01ms partial against 3.0ms plain. It also
     * keeps the index at the few hundred rows that are actually linked.
     *
     * Being partial, it cannot serve a `transferAccountId is null` lookup the
     * way the full index it replaced could. Nothing needs one today because
     * `txn_amount_idx` took over the transfer self-join's access path — so
     * dropping *that* index would regress the join twice over, once directly
     * and once by leaving this side with no usable index either.
     *
     * `drizzle-kit push` cannot round-trip this `where` clause and so drops and
     * recreates the index on every run (~6ms, harmless — see CLAUDE.md). No
     * spelling avoids it: bare, double-quoted and backtick-quoted were all
     * measured, so don't go hunting for one.
     */
    index("txn_transfer_target_idx")
      .on(t.transferAccountId, t.accountId, t.merchant)
      .where(sql`\`transfer_account_id\` is not null`),
    /**
     * `rawCandidatePairs` joins the ledger to itself on `i.amount_cents =
     * -o.amount_cents`. That is an ordinary equality lookup against the inner
     * row, so it indexes — without this SQLite builds a transient index of the
     * whole table on every call, which is the bulk of a 35ms query.
     */
    index("txn_amount_idx").on(t.amountCents),
    /** `importedRegisterSearch`, framing the register on what a commit added. */
    index("txn_import_batch_idx").on(t.importBatchId),
  ],
);

/** Dismissed transfer suggestions, so they never resurface. txnAId < txnBId. */
export const transferRejections = sqliteTable(
  "transfer_rejections",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    txnAId: integer("txn_a_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    txnBId: integer("txn_b_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("transfer_reject_pair_idx").on(t.txnAId, t.txnBId)],
);

export const transactionSplits = sqliteTable(
  "transaction_splits",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    transactionId: integer("transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    categoryId: integer("category_id")
      .notNull()
      .references(() => categories.id),
    amountCents: integer("amount_cents").notNull(),
    memo: text("memo"),
  },
  (t) => [index("split_transaction_idx").on(t.transactionId)],
);

/**
 * A known balance for an account on a date — the anchor points the running
 * balance is derived from. Sign is always household perspective: assets
 * positive, liabilities (credit cards) negative.
 */
export const balanceSnapshots = sqliteTable(
  "balance_snapshots",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    date: text("date").notNull(),
    balanceCents: integer("balance_cents").notNull(),
    source: text("source", { enum: ["import", "manual"] }).notNull(),
    note: text("note"),
    importBatchId: integer("import_batch_id").references(
      () => importBatches.id,
    ),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("balance_account_date_idx").on(t.accountId, t.date)],
);

/**
 * "statement" is a mixed file — transactions plus the closing balance, which is
 * what a bank or card PDF actually contains.
 */
export const BATCH_KINDS = [
  "transactions",
  "balances",
  "statement",
  "amazon_orders",
] as const;
export const BATCH_STATUSES = [
  "mapping",
  "review",
  "committed",
  "discarded",
] as const;

/**
 * Which of the three upload flows a session belongs to. `import` is the CSV
 * transaction import — files are the source of the ledger. `reconcile` is the
 * month-end close against PDF statements — every line is checked off against
 * the books and the ones they turn out to be missing are offered. `bulk` is the
 * same close machinery run unattended over a whole folder, which on an account
 * with no ledger yet means the statements *become* the ledger. The three never
 * mix in one session.
 */
export const SESSION_PURPOSES = ["import", "reconcile", "bulk"] as const;
export type SessionPurpose = (typeof SESSION_PURPOSES)[number];

/** One upload of N files. Batches under it are reviewed and committed together. */
export const importSessions = sqliteTable("import_sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  purpose: text("purpose", { enum: SESSION_PURPOSES }).notNull().default("import"),
  status: text("status", { enum: ["open", "committed", "discarded"] })
    .notNull()
    .default("open"),
  /** Files in the upload that could not be read at all, and why */
  notesJson: text("notes_json"),
  /**
   * A bulk run's own bookkeeping (`BulkState` in `app/.server/import/bulk.ts`):
   * which phase it is in, its settings, and the categorize id list. Persisted
   * rather than held in the browser so closing the tab pauses the run instead
   * of losing it — see the driver notes in CLAUDE.md. Null for other purposes.
   */
  bulkStateJson: text("bulk_state_json"),
  createdAt: createdAt(),
  committedAt: integer("committed_at"),
});

export const importBatches = sqliteTable("import_batches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").references(() => importSessions.id),
  accountId: integer("account_id").references(() => accounts.id),
  /**
   * Account description as it read at import time ("Chase · Checking ··1234").
   * Snapshotted so history stays readable after a rename, and so account-less
   * batches (Amazon orders) still say where they came from.
   */
  accountLabel: text("account_label"),
  kind: text("kind", { enum: BATCH_KINDS }).notNull(),
  sourceType: text("source_type", { enum: ["pdf", "csv"] }).notNull(),
  filename: text("filename").notNull(),
  fileHash: text("file_hash").notNull(),
  status: text("status", { enum: BATCH_STATUSES }).notNull(),
  /** Date range of the rows detected in this file (ISO YYYY-MM-DD) */
  periodStart: text("period_start"),
  periodEnd: text("period_end"),
  /** Rows detected in the file (how many were written lives in statsJson) */
  rowCount: integer("row_count"),
  statsJson: text("stats_json"),
  createdAt: createdAt(),
  committedAt: integer("committed_at"),
});

export const STAGED_STATUSES = [
  "new",
  "duplicate",
  "possible_duplicate",
  "excluded",
] as const;
export type StagedStatus = (typeof STAGED_STATUSES)[number];

export const ROW_KINDS = ["transaction", "balance"] as const;
export type RowKind = (typeof ROW_KINDS)[number];

export const stagedRows = sqliteTable(
  "staged_rows",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    batchId: integer("batch_id")
      .notNull()
      .references(() => importBatches.id, { onDelete: "cascade" }),
    /** One batch can stage both — a statement carries transactions and a balance. */
    rowKind: text("row_kind", { enum: ROW_KINDS }).notNull().default("transaction"),
    rowIndex: integer("row_index").notNull(),
    /** Normalized: {date, description, merchant, amountCents} or {date, balanceCents} */
    dataJson: text("data_json").notNull(),
    dedupeHash: text("dedupe_hash").notNull(),
    status: text("status", { enum: STAGED_STATUSES }).notNull(),
    duplicateOfId: integer("duplicate_of_id").references(() => transactions.id, {
      onDelete: "set null",
    }),
    /**
     * Another file in the same upload already covers this row. Kept apart from
     * `status` — which records whether the row is already in the ledger — so
     * overlap can be recomputed when files are added, reassigned or dropped
     * without trampling that or a manual exclude.
     */
    supersededByBatchId: integer("superseded_by_batch_id").references(
      (): AnySQLiteColumn => importBatches.id,
      { onDelete: "set null" },
    ),
  },
  (t) => [index("staged_batch_idx").on(t.batchId)],
);

/**
 * How far one file in a bulk run has got. The happy path is
 * `queued → identified → staged → committed → categorized`; the rest are places
 * a file stops. `needs_input` is waiting on an answer (`questionJson`); `held`
 * staged but was kept out of the automatic commit — an extraction that does not
 * tie out to its own printed balances, which is the one warning nobody should
 * be able to sail past.
 */
export const BULK_FILE_STATUSES = [
  "queued",
  "identified",
  "staged",
  "committed",
  "categorized",
  "needs_input",
  "held",
  "skipped",
  "failed",
] as const;
export type BulkFileStatus = (typeof BULK_FILE_STATUSES)[number];

/**
 * One statement in a bulk run, tracked from the moment it is uploaded rather
 * than from the moment it parses. An `import_batch` only exists once extraction
 * has succeeded, so a queued or failed file has no batch to live on — and the
 * run has to survive a reload, which means every file's position has to be a
 * row rather than a step in a loop somebody is waiting on.
 */
export const bulkFiles = sqliteTable(
  "bulk_files",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => importSessions.id, { onDelete: "cascade" }),
    /** Position in the upload — the order files are worked through. */
    orderIndex: integer("order_index").notNull(),
    filename: text("filename").notNull(),
    /** Path within the chosen folder, so two `statement.pdf`s stay tellable apart. */
    relPath: text("rel_path"),
    fileHash: text("file_hash"),
    sizeBytes: integer("size_bytes"),
    status: text("status", { enum: BULK_FILE_STATUSES }).notNull().default("queued"),
    accountId: integer("account_id").references(() => accounts.id),
    /** How the account was arrived at, in the user's words. */
    accountAssignment: text("account_assignment"),
    batchId: integer("batch_id").references(() => importBatches.id, {
      onDelete: "set null",
    }),
    /** A `BulkQuestion` while status is `needs_input`, else null. */
    questionJson: text("question_json"),
    /** Why the file stopped, for `failed`, `skipped` and `held`. */
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [index("bulk_file_session_idx").on(t.sessionId, t.orderIndex)],
);

export const csvMappings = sqliteTable(
  "csv_mappings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    /** Lowercased headers joined with "|" */
    headerSignature: text("header_signature").notNull(),
    mappingJson: text("mapping_json").notNull(),
    createdAt: createdAt(),
    lastUsedAt: integer("last_used_at"),
  },
  (t) => [
    uniqueIndex("mapping_account_signature_idx").on(
      t.accountId,
      t.headerSignature,
    ),
  ],
);

export const merchantMemory = sqliteTable("merchant_memory", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  normalizedMerchant: text("normalized_merchant").notNull().unique(),
  categoryId: integer("category_id")
    .notNull()
    .references(() => categories.id),
  source: text("source", { enum: ["user", "ai"] }).notNull(),
  useCount: integer("use_count").notNull().default(1),
  updatedAt: integer("updated_at")
    .notNull()
    .default(sql`(unixepoch())`),
});

export const amazonOrders = sqliteTable("amazon_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** Amazon's order ID, e.g. 113-1234567-1234567 */
  orderId: text("order_id").notNull().unique(),
  orderDate: text("order_date").notNull(),
  totalCents: integer("total_cents").notNull(),
  importBatchId: integer("import_batch_id").references(() => importBatches.id),
  createdAt: createdAt(),
});

export const amazonOrderItems = sqliteTable(
  "amazon_order_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orderId: integer("order_id")
      .notNull()
      .references(() => amazonOrders.id, { onDelete: "cascade" }),
    description: text("description").notNull(),
    quantity: integer("quantity").notNull().default(1),
    totalCents: integer("total_cents").notNull(),
    asin: text("asin"),
    categoryId: integer("category_id").references(() => categories.id),
  },
  (t) => [index("amazon_item_order_idx").on(t.orderId)],
);

export const MATCH_STATUSES = ["confirmed", "suggested", "rejected"] as const;

export const amazonMatches = sqliteTable(
  "amazon_matches",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    transactionId: integer("transaction_id")
      .notNull()
      .references(() => transactions.id, { onDelete: "cascade" }),
    orderId: integer("order_id")
      .notNull()
      .references(() => amazonOrders.id, { onDelete: "cascade" }),
    /** Portion of this transaction attributed to this order */
    amountCents: integer("amount_cents").notNull(),
    matchType: text("match_type", { enum: ["auto", "manual"] }).notNull(),
    status: text("status", { enum: MATCH_STATUSES }).notNull(),
    confidence: real("confidence"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("amazon_match_txn_order_idx").on(t.transactionId, t.orderId),
  ],
);

export const accountsRelations = relations(accounts, ({ many }) => ({
  transactions: many(transactions),
  balanceSnapshots: many(balanceSnapshots),
  csvMappings: many(csvMappings),
}));

export const categoriesRelations = relations(categories, ({ many }) => ({
  transactions: many(transactions),
  splits: many(transactionSplits),
  merchantMemory: many(merchantMemory),
}));

export const transactionsRelations = relations(
  transactions,
  ({ one, many }) => ({
    account: one(accounts, {
      fields: [transactions.accountId],
      references: [accounts.id],
    }),
    category: one(categories, {
      fields: [transactions.categoryId],
      references: [categories.id],
    }),
    importBatch: one(importBatches, {
      fields: [transactions.importBatchId],
      references: [importBatches.id],
    }),
    transferPeer: one(transactions, {
      fields: [transactions.transferPeerId],
      references: [transactions.id],
      relationName: "transferPeer",
    }),
    splits: many(transactionSplits),
    amazonMatches: many(amazonMatches),
  }),
);

export const transactionSplitsRelations = relations(
  transactionSplits,
  ({ one }) => ({
    transaction: one(transactions, {
      fields: [transactionSplits.transactionId],
      references: [transactions.id],
    }),
    category: one(categories, {
      fields: [transactionSplits.categoryId],
      references: [categories.id],
    }),
  }),
);

export const balanceSnapshotsRelations = relations(
  balanceSnapshots,
  ({ one }) => ({
    account: one(accounts, {
      fields: [balanceSnapshots.accountId],
      references: [accounts.id],
    }),
  }),
);

export const importSessionsRelations = relations(importSessions, ({ many }) => ({
  batches: many(importBatches),
  bulkFiles: many(bulkFiles),
}));

export const bulkFilesRelations = relations(bulkFiles, ({ one }) => ({
  session: one(importSessions, {
    fields: [bulkFiles.sessionId],
    references: [importSessions.id],
  }),
  account: one(accounts, {
    fields: [bulkFiles.accountId],
    references: [accounts.id],
  }),
  batch: one(importBatches, {
    fields: [bulkFiles.batchId],
    references: [importBatches.id],
  }),
}));

export const importBatchesRelations = relations(
  importBatches,
  ({ one, many }) => ({
    session: one(importSessions, {
      fields: [importBatches.sessionId],
      references: [importSessions.id],
    }),
    account: one(accounts, {
      fields: [importBatches.accountId],
      references: [accounts.id],
    }),
    stagedRows: many(stagedRows),
    transactions: many(transactions),
  }),
);

export const stagedRowsRelations = relations(stagedRows, ({ one }) => ({
  batch: one(importBatches, {
    fields: [stagedRows.batchId],
    references: [importBatches.id],
  }),
  duplicateOf: one(transactions, {
    fields: [stagedRows.duplicateOfId],
    references: [transactions.id],
  }),
}));

export const csvMappingsRelations = relations(csvMappings, ({ one }) => ({
  account: one(accounts, {
    fields: [csvMappings.accountId],
    references: [accounts.id],
  }),
}));

export const merchantMemoryRelations = relations(merchantMemory, ({ one }) => ({
  category: one(categories, {
    fields: [merchantMemory.categoryId],
    references: [categories.id],
  }),
}));

export const amazonOrdersRelations = relations(
  amazonOrders,
  ({ one, many }) => ({
    items: many(amazonOrderItems),
    matches: many(amazonMatches),
    importBatch: one(importBatches, {
      fields: [amazonOrders.importBatchId],
      references: [importBatches.id],
    }),
  }),
);

export const amazonOrderItemsRelations = relations(
  amazonOrderItems,
  ({ one }) => ({
    order: one(amazonOrders, {
      fields: [amazonOrderItems.orderId],
      references: [amazonOrders.id],
    }),
    category: one(categories, {
      fields: [amazonOrderItems.categoryId],
      references: [categories.id],
    }),
  }),
);

export const amazonMatchesRelations = relations(amazonMatches, ({ one }) => ({
  transaction: one(transactions, {
    fields: [amazonMatches.transactionId],
    references: [transactions.id],
  }),
  order: one(amazonOrders, {
    fields: [amazonMatches.orderId],
    references: [amazonOrders.id],
  }),
}));

export type Account = typeof accounts.$inferSelect;
export type Category = typeof categories.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type TransactionSplit = typeof transactionSplits.$inferSelect;
export type BalanceSnapshot = typeof balanceSnapshots.$inferSelect;
export type ImportBatch = typeof importBatches.$inferSelect;
export type ImportSession = typeof importSessions.$inferSelect;
export type StagedRow = typeof stagedRows.$inferSelect;
export type BulkFile = typeof bulkFiles.$inferSelect;
export type CsvMapping = typeof csvMappings.$inferSelect;
export type MerchantMemoryRow = typeof merchantMemory.$inferSelect;
export type AmazonOrder = typeof amazonOrders.$inferSelect;
export type AmazonOrderItem = typeof amazonOrderItems.$inferSelect;
export type AmazonMatch = typeof amazonMatches.$inferSelect;
export type TransferRejection = typeof transferRejections.$inferSelect;
