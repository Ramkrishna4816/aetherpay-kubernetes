import { randomUUID } from "node:crypto";
import type { Request } from "express";
import type { Kysely } from "kysely";
import type { Pool } from "pg";
import type { DatabaseSchema } from "../ledger/schema.js";
import type { Currency } from "../domain/paymentIntent.js";
import { matchSettlements, type AcquirerSettlementRecord } from "../reconciliation/engine.js";
import { fetchLedgerReconciliationData } from "../reconciliation/fetcher.js";
import { recordReconciliationDiscrepancy } from "../observability.js";
import { inputObject, invalid, isCurrency, missing, pagination, runDomain } from "./http.js";
import { parseMinorAmount } from "./validation.js";

const runColumns = `run_id AS "runId",processed_count AS "processedCount",matched_count AS "matchedCount",
  discrepancy_count AS "discrepancyCount",total_settled_volume AS "totalSettledVolume",
  net_variance AS "netVariance",currency,created_at AS "createdAt",window_start AS "windowStart",window_end AS "windowEnd"`;

export async function listReconciliationRuns(pool: Pool, req: Request, merchantId: string) {
  const { limit, offset } = pagination(req);
  const [data, count] = await Promise.all([
    pool.query(
      `SELECT ${runColumns} FROM reconciliation_runs WHERE merchant_id=$1 ORDER BY created_at DESC,run_id DESC LIMIT $2 OFFSET $3`,
      [merchantId, limit, offset]
    ),
    pool.query<{ total: number }>("SELECT COUNT(*)::int AS total FROM reconciliation_runs WHERE merchant_id=$1", [merchantId]),
  ]);
  return { runs: data.rows, total: count.rows[0]?.total ?? 0 };
}

export async function reconciliationRun(pool: Pool, merchantId: string, runId: string) {
  const { rows: [report] } = await pool.query(
    `SELECT ${runColumns} FROM reconciliation_runs WHERE merchant_id=$1 AND run_id=$2`, [merchantId, runId]
  );
  if (!report) throw missing("Reconciliation run");
  const { rows: discrepancies } = await pool.query(
    `SELECT d.intent_id AS "intentId",d.reason,d.expected_gross AS "expectedGross",d.actual_gross AS "actualGross",
       d.delta_gross AS "deltaGross",d.fee_variance AS "feeVariance",d.details,d.currency,
       CASE WHEN d.reason='CURRENCY_MISMATCH' THEN p.currency ELSE COALESCE(d.currency,r.currency) END AS "expectedCurrency",
       COALESCE(d.currency,r.currency) AS "actualCurrency"
     FROM reconciliation_discrepancies d JOIN reconciliation_runs r USING(run_id)
     LEFT JOIN payment_intents p ON p.id=d.intent_id AND p.merchant_id=r.merchant_id
     WHERE r.merchant_id=$1 AND d.run_id=$2 ORDER BY d.id`, [merchantId, runId]
  );
  return { ...report, discrepancies };
}

function parseUtcTimestamp(value: unknown) {
  if (typeof value !== "string") return undefined;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!parts) return undefined;
  const date = new Date(value);
  const normalized = `${parts[1]}.${(parts[2] ?? "").padEnd(3, "0")}Z`;
  // Date normalizes invalid calendar days, so require the parsed value to round-trip.
  return Number.isFinite(date.getTime()) && date.toISOString() === normalized ? date : undefined;
}

function parseWindow(value: unknown) {
  if (value === undefined) return undefined;
  const body = inputObject(value, ["start", "end"]);
  const start = parseUtcTimestamp(body.start);
  const end = parseUtcTimestamp(body.end);
  if (!start || !end) throw invalid("Provide UTC start and end timestamps for the settlement period.");
  if (end <= start || end.getTime() - start.getTime() > 31 * 86_400_000) {
    throw invalid("The settlement period must be between one instant and 31 days.");
  }
  return { start, end };
}

export async function recordReconciliation(pool: Pool, db: Kysely<DatabaseSchema>, merchantId: string, value: unknown) {
  const body = inputObject(value, ["settlementRecords", "window"]);
  const window = parseWindow(body.window);
  const incoming = body.settlementRecords;
  if (!Array.isArray(incoming) || incoming.length === 0 || incoming.length > 1000) {
    throw invalid("Provide 1–1000 settlement records in one currency.");
  }
  const createdAt = new Date();
  const records: AcquirerSettlementRecord[] = incoming.map((item: unknown) => {
    const data = inputObject(item, ["intentId", "acquirerTxId", "grossAmount", "feeAmount", "currency", "settledAt"]);
    if (typeof data.intentId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(data.intentId) ||
        typeof data.acquirerTxId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(data.acquirerTxId) || !isCurrency(data.currency)) {
      throw invalid("Records require valid payment and gateway IDs and a supported currency.");
    }
    const settledAt = data.settledAt === undefined && !window ? createdAt : parseUtcTimestamp(data.settledAt);
    if (!settledAt || window && (settledAt < window.start || settledAt >= window.end)) {
      throw invalid("Each record must have a valid settlement timestamp within the requested period.");
    }
    try {
      const grossAmount = parseMinorAmount(data.grossAmount);
      const feeAmount = data.feeAmount === "0" || data.feeAmount === 0 ? 0n : parseMinorAmount(data.feeAmount);
      return { intentId: data.intentId, acquirerTxId: data.acquirerTxId, grossAmount, feeAmount, currency: data.currency, settledAt };
    } catch {
      throw invalid("Settlement amounts must use decimal minor units.");
    }
  });
  const currency = records[0]!.currency as Currency;
  if (records.some((record) => record.currency !== currency)) throw invalid("Use a single currency per run.");

  const intentIds = records.map((record) => record.intentId);
  const internal = await runDomain(fetchLedgerReconciliationData(db, window ? undefined : intentIds, window ? currency : undefined, {
    merchantId,
    ...(window ? { ...window, includeOtherCurrencyIntentIds: intentIds } : {}),
  }));
  if (window && internal.length > 1000) throw invalid("The settlement period covers too many captures. Select a shorter period.");
  const report = matchSettlements({ runId: `rec_${randomUUID()}`, acquirerRecords: records, internalRecords: internal });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO reconciliation_runs(run_id,merchant_id,processed_count,matched_count,discrepancy_count,
        total_settled_volume,net_variance,currency,created_at,window_start,window_end)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [report.runId, merchantId, report.processedCount, report.matchedCount, report.discrepancyCount,
        report.totalSettledVolume.toString(), report.netVariance.toString(), currency, createdAt, window?.start, window?.end]
    );
    if (report.discrepancies.length > 0) {
      const discrepancies = report.discrepancies.map((item) => ({
        intent_id: item.intentId, reason: item.reason, expected_gross: item.expectedGross.toString(),
        actual_gross: item.actualGross.toString(), delta_gross: item.deltaGross.toString(),
        fee_variance: item.feeVariance.toString(), details: item.details, currency: item.currency ?? currency,
      }));
      await client.query(
        `INSERT INTO reconciliation_discrepancies(run_id,intent_id,reason,expected_gross,actual_gross,
          delta_gross,fee_variance,details,currency)
         SELECT $1, i.intent_id,i.reason,i.expected_gross,i.actual_gross,i.delta_gross,i.fee_variance,i.details,i.currency
         FROM jsonb_to_recordset($2::jsonb) AS i(intent_id text,reason text,expected_gross numeric,
          actual_gross numeric,delta_gross numeric,fee_variance numeric,details text,currency text)`,
        [report.runId, JSON.stringify(discrepancies)]
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  recordReconciliationDiscrepancy(report.discrepancyCount);
  return reconciliationRun(pool, merchantId, report.runId);
}

/** Simulated acquirer feed for this merchant's captures. One fee is altered so the report has a variance to explain. */
export async function simulatedSettlementFeed(db: Kysely<DatabaseSchema>, merchantId: string, currency: Currency) {
  const captures = (await runDomain(fetchLedgerReconciliationData(db, undefined, currency, { merchantId }))).slice(0, 1000);
  const settlementRecords = captures.flatMap((capture, index) => capture.gatewayTransactionId ? [{
    intentId: capture.intentId, acquirerTxId: capture.gatewayTransactionId, grossAmount: capture.grossSettled.toString(),
    feeAmount: (capture.feeRetained + (index === 0 ? 10n : 0n)).toString(), currency,
  }] : []);
  return { simulated: true, settlementRecords };
}
