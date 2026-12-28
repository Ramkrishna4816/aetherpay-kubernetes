import type { Request } from "express";
import type { Pool } from "pg";
import { type Kysely, sql } from "kysely";
import type { TraceSpan } from "../gateway/connector.js";
import type { DatabaseSchema, PaymentOperationsTable } from "../ledger/schema.js";
import { deserializeState, serializePaymentIntent } from "../engine/paymentIntentRepository.js";
import { invalid, isCurrency, missing, pagination, pathId, queryValue } from "./http.js";

type PaymentRow = { state_json: string; created_at: Date; updated_at: Date };
export const publicPayment = (row: PaymentRow) => ({
  ...serializePaymentIntent(deserializeState(row.state_json)),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const paymentStatuses = new Set([
  "RequiresPaymentMethod", "Processing", "RequiresAction", "Authorized", "Captured",
  "Cancelled", "PartiallyRefunded", "Refunded", "Failed",
]);

export async function listPayments(pool: Pool, req: Request, merchantId: string) {
  const { limit, offset } = pagination(req);
  const search = queryValue(req.query.search) ?? null;
  const currency = queryValue(req.query.currency) ?? null;
  const status = queryValue(req.query.status) ?? null;
  if (currency && !isCurrency(currency) || status && !paymentStatuses.has(status)) throw invalid("Invalid payment filter.");
  const filter = `merchant_id=$1
    AND ($2::text IS NULL OR STRPOS(LOWER(id), LOWER($2)) > 0
      OR STRPOS(LOWER(state_json::jsonb->>'gatewayTransactionId'), LOWER($2)) > 0)
    AND ($3::text IS NULL OR currency=$3)
    AND ($4::text IS NULL OR (CASE WHEN status='Succeeded' THEN 'Captured' ELSE status END)=$4)`;
  const [rows, count] = await Promise.all([
    pool.query<PaymentRow>(
      `SELECT state_json,created_at,updated_at FROM payment_intents WHERE ${filter}
       ORDER BY created_at DESC,id DESC LIMIT $5 OFFSET $6`,
      [merchantId, search, currency, status, limit, offset]
    ),
    pool.query<{ total: number }>(`SELECT COUNT(*)::int AS total FROM payment_intents WHERE ${filter}`, [merchantId, search, currency, status]),
  ]);
  return { payments: rows.rows.map(publicPayment), total: count.rows[0]?.total ?? 0 };
}

export async function overview(pool: Pool, merchantId: string) {
  const [statuses, amounts, recent, ledger] = await Promise.all([
    pool.query(
      `SELECT CASE WHEN status='Succeeded' THEN 'Captured' ELSE status END AS status,
        COUNT(*)::int AS count FROM payment_intents WHERE merchant_id=$1 GROUP BY 1 ORDER BY 1`, [merchantId]
    ),
    pool.query(
      `SELECT currency,SUM(amount)::text AS amount,
         COALESCE(SUM(amount) FILTER (WHERE status IN ('Captured','Succeeded','PartiallyRefunded','Refunded')), 0)::text AS captured,
         COALESCE(SUM((state_json::jsonb->>'refundedAmount')::numeric), 0)::text AS refunded
       FROM payment_intents WHERE merchant_id=$1 GROUP BY currency ORDER BY currency`, [merchantId]
    ),
    pool.query<PaymentRow>(
      "SELECT state_json,created_at,updated_at FROM payment_intents WHERE merchant_id=$1 ORDER BY created_at DESC,id DESC LIMIT 8", [merchantId]
    ),
    pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM posting_lines l JOIN journal_transactions j ON j.id=l.transaction_id
       JOIN payment_intents p ON p.id=j.intent_id WHERE p.merchant_id=$1`, [merchantId]
    ),
  ]);
  return { paymentsByStatus: statuses.rows, volumeByCurrency: amounts.rows, recentPayments: recent.rows.map(publicPayment), ledgerEntryCount: ledger.rows[0]?.count ?? 0 };
}

export async function listLedger(pool: Pool, req: Request, merchantId: string) {
  const { limit, offset } = pagination(req);
  const currency = queryValue(req.query.currency) ?? null;
  if (currency && !isCurrency(currency)) throw invalid("Invalid currency filter.");
  const payment = queryValue(req.query.paymentIntentId, 64);
  const paymentId = payment ? pathId(payment, 64) : null;
  const from = `FROM posting_lines l JOIN journal_transactions j ON j.id=l.transaction_id
    JOIN payment_intents p ON p.id=j.intent_id
    WHERE p.merchant_id=$1 AND ($2::text IS NULL OR p.currency=$2) AND ($3::text IS NULL OR p.id=$3)`;
  const [rows, count] = await Promise.all([
    pool.query(
      `SELECT l.id::text,j.id AS "transactionId",p.id AS "paymentIntentId",j.description,
        j.posted_at AS "postedAt",p.currency,l.account_id AS "accountId",l.direction,l.amount
       ${from} ORDER BY j.posted_at DESC,j.id DESC,l.id LIMIT $4 OFFSET $5`,
      [merchantId, currency, paymentId, limit, offset]
    ),
    pool.query<{ total: number }>(`SELECT COUNT(*)::int AS total ${from}`, [merchantId, currency, paymentId]),
  ]);
  return { entries: rows.rows, total: count.rows[0]?.total ?? 0 };
}

export async function gatewayExecutions(pool: Pool, merchantId: string) {
  const { rows } = await pool.query(
    `SELECT operation_id AS id,intent_id AS "paymentIntentId",operation,outcome,trace,created_at AS "createdAt"
     FROM gateway_execution_logs WHERE merchant_id=$1 ORDER BY created_at DESC,operation_id DESC LIMIT 50`,
    [merchantId]
  );
  return rows;
}

export async function recordGatewayExecution(db: Kysely<DatabaseSchema>, execution: {
  operationId: string; merchantId: string; paymentIntentId: string; operation: string; outcome: string; trace: TraceSpan[];
}) {
  if (execution.trace.length === 0) return;
  try {
    const { operationId, merchantId, paymentIntentId, operation, outcome, trace } = execution;
    await sql`INSERT INTO gateway_execution_logs(operation_id,merchant_id,intent_id,operation,outcome,trace)
      VALUES (${operationId},${merchantId},${paymentIntentId},${operation},${outcome},${JSON.stringify(trace)}::jsonb)
      ON CONFLICT (operation_id) DO UPDATE SET outcome=EXCLUDED.outcome,trace=EXCLUDED.trace`.execute(db);
  } catch {
    console.warn(JSON.stringify({ event: "gateway_execution_log_unavailable", operationId: execution.operationId }));
  }
}

type OperationKind = PaymentOperationsTable["kind"];

export async function unresolvedOperation(pool: Pool, merchantId: string, intentId: string) {
  const { rows } = await pool.query<{ kind: OperationKind; key: string; request: string | null; status: string; updatedAt: Date }>(
    `SELECT kind,idempotency_key AS key,request_json AS request,status,updated_at AS "updatedAt" FROM payment_operations
     WHERE merchant_id=$1 AND intent_id=$2 AND status IN ('PENDING','UNKNOWN','COMMITTED') LIMIT 1`, [merchantId, intentId]
  );
  return rows[0] ?? null;
}

/** Durable history for one payment, assembled from the records each subsystem committed. */
export async function paymentTimeline(pool: Pool, merchantId: string, intentId: string) {
  const owned = await pool.query("SELECT 1 FROM payment_intents WHERE id=$1 AND merchant_id=$2", [intentId, merchantId]);
  if (!owned.rowCount) throw missing("Payment intent");
  const [entries, pending] = await Promise.all([
    pool.query(
      `SELECT * FROM (
         SELECT 'event' AS category,e.id,e.event_type AS title,NULL::text AS detail,NULL::text AS status,e.created_at AS "at",1 AS rank
         FROM payment_events e WHERE e.intent_id=$1
         UNION ALL
         SELECT 'gateway',g.operation_id,g.operation,NULL,g.outcome,g.created_at,0 FROM gateway_execution_logs g WHERE g.intent_id=$1
         UNION ALL
         SELECT 'journal',j.id,j.description,j.id,NULL,j.posted_at,2 FROM journal_transactions j WHERE j.intent_id=$1
         UNION ALL
         SELECT 'webhook',d.id::text,e.event_type,w.endpoint_url,d.status,d.updated_at,3
         FROM webhook_deliveries d JOIN payment_events e ON e.id=d.event_id JOIN webhook_endpoints w ON w.id=d.endpoint_id
         WHERE e.intent_id=$1 AND w.merchant_id=$2
       ) history ORDER BY "at",rank,id LIMIT 300`, [intentId, merchantId]
    ),
    unresolvedOperation(pool, merchantId, intentId),
  ]);
  return {
    entries: entries.rows.map(({ rank: _rank, ...entry }) => entry),
    pendingOperation: pending && { kind: pending.kind, status: pending.status, updatedAt: pending.updatedAt, recoverable: pending.request !== null },
  };
}

export async function ledgerBalances(pool: Pool, merchantId: string) {
  const { rows } = await pool.query(
    `SELECT a.currency,SPLIT_PART(a.id,':',1)||':'||SPLIT_PART(a.id,':',2) AS account,a.account_type AS "accountType",
       COALESCE(SUM(l.amount) FILTER (WHERE l.direction='DEBIT'),0)::text AS debits,
       COALESCE(SUM(l.amount) FILTER (WHERE l.direction='CREDIT'),0)::text AS credits,
       SUM(CASE WHEN (l.direction='DEBIT')=(a.account_type IN ('ASSET','EXPENSE')) THEN l.amount ELSE -l.amount END)::text AS balance
     FROM posting_lines l JOIN accounts a ON a.id=l.account_id
     JOIN journal_transactions j ON j.id=l.transaction_id JOIN payment_intents p ON p.id=j.intent_id
     WHERE p.merchant_id=$1 GROUP BY a.id,a.currency,a.account_type ORDER BY a.currency,a.account_type,a.id`, [merchantId]
  );
  return { balances: rows };
}

export async function analytics(pool: Pool, req: Request, merchantId: string) {
  const currency = queryValue(req.query.currency) ?? "USD";
  if (!isCurrency(currency)) throw invalid("Invalid currency filter.");
  const days = queryValue(req.query.days) ?? "14";
  if (!/^(7|14|30)$/.test(days)) throw invalid("Days must be 7, 14, or 30.");
  const succeeded = "('Authorized','Captured','Succeeded','PartiallyRefunded','Refunded','Cancelled')";
  const [daily, rates, gateways] = await Promise.all([
    pool.query(
      `WITH range AS (SELECT generate_series(0,$3::int-1) AS n), days AS (
         SELECT date_trunc('day',NOW() AT TIME ZONE 'UTC') - n * INTERVAL '1 day' AS day FROM range
       ), payments AS (
         SELECT date_trunc('day',created_at AT TIME ZONE 'UTC') AS day,COUNT(*)::int AS created,
           COUNT(*) FILTER (WHERE status IN ${succeeded})::int AS succeeded,COUNT(*) FILTER (WHERE status='Failed')::int AS failed
         FROM payment_intents WHERE merchant_id=$1 AND created_at>=NOW()-($3::int+1)*INTERVAL '1 day' GROUP BY 1
       ), captures AS (
         SELECT date_trunc('day',j.posted_at AT TIME ZONE 'UTC') AS day,SUM(p.amount)::text AS captured
         FROM journal_transactions j JOIN payment_intents p ON p.id=j.intent_id
         WHERE p.merchant_id=$1 AND p.currency=$2 AND LEFT(j.id,8)='capture_' AND j.posted_at>=NOW()-($3::int+1)*INTERVAL '1 day' GROUP BY 1
       )
       SELECT TO_CHAR(d.day,'YYYY-MM-DD') AS date,COALESCE(p.created,0) AS created,COALESCE(p.succeeded,0) AS succeeded,
         COALESCE(p.failed,0) AS failed,COALESCE(c.captured,'0') AS captured
       FROM days d LEFT JOIN payments p USING(day) LEFT JOIN captures c USING(day) ORDER BY d.day`, [merchantId, currency, days]
    ),
    pool.query(
      `SELECT COUNT(*) FILTER (WHERE status IN ${succeeded})::int AS authorized,COUNT(*) FILTER (WHERE status='Failed')::int AS declined,
         COUNT(*) FILTER (WHERE status IN ('Captured','Succeeded','PartiallyRefunded','Refunded'))::int AS captured,
         COUNT(*) FILTER (WHERE status IN ('PartiallyRefunded','Refunded'))::int AS refunded
       FROM payment_intents WHERE merchant_id=$1 AND created_at>=NOW()-$2::int*INTERVAL '1 day'`, [merchantId, days]
    ),
    pool.query(
      `SELECT SUBSTRING(s.span->>'name' FROM ': ([A-Z]+)') AS gateway,COUNT(*)::int AS attempts,
         COUNT(*) FILTER (WHERE s.span->>'status'='ERROR')::int AS errors,
         ROUND(AVG((s.span->>'durationMs')::numeric))::int AS "averageMs"
       FROM gateway_execution_logs g CROSS JOIN LATERAL jsonb_array_elements(g.trace) AS s(span)
       WHERE g.merchant_id=$1 AND g.created_at>=NOW()-$2::int*INTERVAL '1 day'
       GROUP BY 1 ORDER BY attempts DESC,gateway`, [merchantId, days]
    ),
  ]);
  return { currency, days: Number(days), daily: daily.rows, outcomes: rates.rows[0], gateways: gateways.rows };
}

export async function unresolvedCount(pool: Pool, merchantId: string) {
  const { rows } = await pool.query<{ count: number }>(
    "SELECT COUNT(*)::int AS count FROM payment_operations WHERE merchant_id=$1 AND status IN ('PENDING','UNKNOWN','COMMITTED')", [merchantId]
  );
  return rows[0]?.count ?? 0;
}
