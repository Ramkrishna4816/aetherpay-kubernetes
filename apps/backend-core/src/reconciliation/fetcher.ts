import { Kysely, sql } from "kysely";
import { Effect } from "effect";
import { DatabaseSchema } from "../ledger/schema.js";
import { Currency } from "../domain/paymentIntent.js";
import { InternalLedgerSummary } from "./engine.js";

export const fetchLedgerReconciliationData = (
  db: Kysely<DatabaseSchema>,
  intentIds?: string[],
  currency?: Currency,
  scope?: { merchantId: string; start?: Date; end?: Date; includeOtherCurrencyIntentIds?: string[] }
): Effect.Effect<InternalLedgerSummary[], Error> =>
  Effect.tryPromise({
    try: async () => {
      // Aggregate at the database instead of loading every posting line into Node.
      // This keeps reconciliation memory usage bounded as the ledger grows.
      let query = db
        .selectFrom("journal_transactions")
        .innerJoin("payment_intents", "payment_intents.id", "journal_transactions.intent_id")
        .innerJoin("posting_lines", "posting_lines.transaction_id", "journal_transactions.id")
        .select([
          "journal_transactions.intent_id",
          "journal_transactions.id as transaction_id",
          "payment_intents.currency",
          sql<string | null>`MAX(payment_intents.state_json::jsonb->>'gatewayTransactionId')`.as("gateway_transaction_id"),
          sql<string>`COALESCE(SUM(CASE WHEN SPLIT_PART(posting_lines.account_id, ':', 1) || ':' || SPLIT_PART(posting_lines.account_id, ':', 2) = 'Assets:GatewayEscrow' AND posting_lines.direction = 'DEBIT' THEN posting_lines.amount ELSE 0 END), 0)`.as("gross_settled"),
          sql<string>`COALESCE(SUM(CASE WHEN SPLIT_PART(posting_lines.account_id, ':', 1) || ':' || SPLIT_PART(posting_lines.account_id, ':', 2) = 'Revenue:PlatformFees' AND posting_lines.direction = 'CREDIT' THEN posting_lines.amount ELSE 0 END), 0)`.as("fee_retained"),
        ])
        .where(sql<boolean>`LEFT(journal_transactions.id, 8) = 'capture_'`)
        .groupBy(["journal_transactions.intent_id", "journal_transactions.id", "payment_intents.currency"]);

      if (intentIds && intentIds.length > 0) {
        query = query.where("journal_transactions.intent_id", "in", intentIds);
      }
      if (currency) {
        const otherCurrencyIntents = scope?.includeOtherCurrencyIntentIds;
        query = otherCurrencyIntents?.length
          ? query.where(eb => eb.or([
            eb("payment_intents.currency", "=", currency),
            eb("journal_transactions.intent_id", "in", otherCurrencyIntents),
          ]))
          : query.where("payment_intents.currency", "=", currency);
      }
      if (scope) query = query.where(sql<boolean>`payment_intents.merchant_id = ${scope.merchantId}`);
      if (scope?.start) query = query.where("journal_transactions.posted_at", ">=", scope.start);
      if (scope?.end) query = query.where("journal_transactions.posted_at", "<", scope.end).limit(1001);
      const rows = await query.execute();

      return rows.map((row) => ({
        intentId: row.intent_id,
        transactionId: row.transaction_id,
        currency: row.currency,
        ...(scope && row.gateway_transaction_id ? { gatewayTransactionId: row.gateway_transaction_id } : {}),
        grossSettled: BigInt(row.gross_settled),
        feeRetained: BigInt(row.fee_retained),
      }));
    },
    catch: (err) => new Error(`Failed to load ledger settlement aggregates: ${String(err)}`),
  });

export interface LedgerIntegrityIssue {
  readonly transactionId: string;
  readonly intentId: string;
  readonly totalDebits: bigint;
  readonly totalCredits: bigint;
  readonly delta: bigint;
}

export const verifyLedgerIntegrity = (db: Kysely<DatabaseSchema>, merchantId?: string): Effect.Effect<{ transactionCount: number; issueCount: number; issues: LedgerIntegrityIssue[] }, Error> =>
  Effect.tryPromise({
    try: async () => {
      const ownership = merchantId ? sql`WHERE p.merchant_id = ${merchantId}` : sql``;
      const result = await sql<{ transaction_count: number; issue_count: number; issues: {
        transaction_id: string; intent_id: string; debits: string; credits: string;
      }[] }>`
        WITH accounts AS (
          SELECT j.id AS transaction_id,j.intent_id,
            COALESCE(SUM(l.amount) FILTER (WHERE l.direction='DEBIT'),0) AS debits,
            COALESCE(SUM(l.amount) FILTER (WHERE l.direction='CREDIT'),0) AS credits
          FROM journal_transactions j JOIN payment_intents p ON p.id=j.intent_id
          LEFT JOIN posting_lines l ON l.transaction_id=j.id ${ownership}
          GROUP BY j.id,j.intent_id
        ), invalid AS (
          SELECT transaction_id,intent_id,debits::text,credits::text FROM accounts
          WHERE debits=0 OR debits<>credits ORDER BY transaction_id
        )
        SELECT (SELECT COUNT(*)::int FROM accounts) AS transaction_count,
          (SELECT COUNT(*)::int FROM invalid) AS issue_count,
          COALESCE((SELECT json_agg(i) FROM (SELECT * FROM invalid LIMIT 100) i),'[]'::json) AS issues
      `.execute(db);
      const row = result.rows[0];
      return {
        transactionCount: row?.transaction_count ?? 0,
        issueCount: row?.issue_count ?? 0,
        issues: (row?.issues ?? []).map((issue) => ({
          transactionId: issue.transaction_id, intentId: issue.intent_id,
          totalDebits: BigInt(issue.debits), totalCredits: BigInt(issue.credits),
          delta: BigInt(issue.debits) - BigInt(issue.credits),
        })),
      };
    },
    catch: (err) => new Error(`Failed to verify ledger integrity: ${String(err)}`),
  });
