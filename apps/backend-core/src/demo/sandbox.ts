import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import type { Pool, PoolClient } from "pg";
import { Either } from "effect";
import { createSandboxSession, sandboxPrefix } from "../api/auth.js";
import { HttpError } from "../api/http.js";
import { recordReconciliation } from "../api/reconciliation.js";
import {
  Authorized, Cancelled, Captured, Failed, MinorUnits, PartiallyRefunded, PaymentIntentId, Refunded, RequiresAction, RequiresPaymentMethod,
  type Currency, type PaymentIntentState,
} from "../domain/paymentIntent.js";
import { serializeState } from "../engine/paymentIntentRepository.js";
import { eventTypeForState, serializeEventState } from "../events.js";
import type { TraceSpan } from "../gateway/connector.js";
import type { AcquirerId } from "../gateway/router.js";
import { accountInCurrency, accountingAccounts } from "../ledger/accounts.js";
import type { DatabaseSchema } from "../ledger/schema.js";
import { buildRefundTransaction } from "../ledger/refund.js";
import { AccountId, JournalTransaction } from "../ledger/types.js";
import type { WebhookService } from "../webhook/lifecycle.js";

export const sandboxHours = 4;
export const sandboxLockId = 493180822;
const day = 86_400_000;
const minute = 60_000;

type Outcome = "captured" | "partial" | "refunded" | "authorized" | "cancelled" | "declined" | "challenge" | "created";
interface Scenario { daysAgo: number; amount: bigint; currency: Currency; outcome: Outcome; gateway?: AcquirerId; failedOver?: AcquirerId }

const scenarios: readonly Scenario[] = [
  { daysAgo: 13, amount: 12_900n, currency: "USD", outcome: "captured" },
  { daysAgo: 13, amount: 4_500n, currency: "EUR", outcome: "captured" },
  { daysAgo: 12, amount: 89_900n, currency: "INR", outcome: "captured" },
  { daysAgo: 11, amount: 25_000n, currency: "USD", outcome: "partial" },
  { daysAgo: 11, amount: 7_250n, currency: "GBP", outcome: "captured" },
  { daysAgo: 10, amount: 1_999n, currency: "USD", outcome: "declined" },
  { daysAgo: 9, amount: 34_900n, currency: "USD", outcome: "captured", gateway: "ADYEN", failedOver: "STRIPE" },
  { daysAgo: 9, amount: 18_000n, currency: "EUR", outcome: "refunded" },
  { daysAgo: 8, amount: 5_400n, currency: "USD", outcome: "captured" },
  { daysAgo: 7, amount: 149_900n, currency: "INR", outcome: "captured" },
  { daysAgo: 7, amount: 9_900n, currency: "USD", outcome: "cancelled" },
  { daysAgo: 6, amount: 62_000n, currency: "USD", outcome: "captured" },
  { daysAgo: 6, amount: 3_100n, currency: "GBP", outcome: "declined" },
  { daysAgo: 5, amount: 21_500n, currency: "EUR", outcome: "captured" },
  { daysAgo: 4, amount: 15_750n, currency: "USD", outcome: "captured" },
  { daysAgo: 4, amount: 48_000n, currency: "GBP", outcome: "partial" },
  { daysAgo: 3, amount: 7_600n, currency: "USD", outcome: "captured", gateway: "ADYEN", failedOver: "STRIPE" },
  { daysAgo: 3, amount: 11_200n, currency: "EUR", outcome: "captured", gateway: "STRIPE", failedOver: "ADYEN" },
  { daysAgo: 2, amount: 27_300n, currency: "USD", outcome: "refunded" },
  { daysAgo: 2, amount: 54_900n, currency: "INR", outcome: "authorized" },
  { daysAgo: 1, amount: 39_900n, currency: "USD", outcome: "captured" },
  { daysAgo: 1, amount: 6_600n, currency: "GBP", outcome: "captured" },
  { daysAgo: 0, amount: 8_800n, currency: "EUR", outcome: "challenge" },
  { daysAgo: 0, amount: 17_500n, currency: "USD", outcome: "authorized" },
  { daysAgo: 0, amount: 4_200n, currency: "USD", outcome: "created" },
];

const hex = () => randomUUID().replaceAll("-", "");
const gatewayRef = (gateway: AcquirerId, operation: string) =>
  `${gateway.toLowerCase()}_${operation}_${createHash("sha256").update(randomUUID()).digest("hex").slice(0, 32)}`;

interface SeededPayment {
  id: string;
  currency: Currency;
  createdAt: Date;
  updatedAt: Date;
  state: PaymentIntentState;
  states: { state: PaymentIntentState; at: Date }[];
  journals: JournalTransaction[];
  executions: { operation: string; outcome: string; at: Date; trace: TraceSpan[] }[];
}

const span = (gateway: AcquirerId, name: string, at: Date, durationMs: number, status: TraceSpan["status"], metadata: Record<string, unknown>): TraceSpan => ({
  id: `span_${hex().slice(0, 12)}`, name: `Acquirer ${name}: ${gateway}`, startedAt: at.getTime(), durationMs, status, metadata: { acquirer: gateway, seeded: true, ...metadata },
});

/** Build one coherent history from the same domain states and journal builder used by live payments. */
function seedPayment(scenario: Scenario, index: number, now: number): SeededPayment {
  const { currency, outcome } = scenario;
  const amount = MinorUnits(scenario.amount);
  const gateway = scenario.gateway ?? (currency === "EUR" ? "ADYEN" : "STRIPE");
  const intentId = PaymentIntentId(`pi_${hex()}`);
  // Same-day records stay in the past regardless of when the sandbox opens.
  const createdAt = new Date(now - scenario.daysAgo * day - (scenario.daysAgo ? (index * 47) % 240 + 60 : 30 - index % 10) * minute);
  const after = (ms: number) => new Date(Math.min(createdAt.getTime() + ms, now - 1000));
  const base = { intentId, amount, currency };
  const created = new RequiresPaymentMethod({ ...base, createdAt });
  const result: SeededPayment = {
    id: intentId, currency, createdAt, updatedAt: createdAt, state: created, states: [{ state: created, at: createdAt }], journals: [], executions: [],
  };
  const move = (state: PaymentIntentState, at: Date) => { result.states.push({ state, at }); result.state = state; result.updatedAt = at; };
  if (outcome === "created") return result;

  const authAt = after(2 * minute);
  const latency = 38 + (index * 13) % 70;
  const failed = scenario.failedOver;
  const retries = failed ? [1, 2, 3].map(attempt => span(failed, "Auth", authAt, latency + attempt * 9, "ERROR", { error: "504 Gateway Timeout (Simulated Chaos)" })) : [];
  const authorize = (status: string, metadata: Record<string, unknown>) => result.executions.push({
    operation: "confirm", outcome: status, at: authAt, trace: [...retries, span(gateway, "Auth", authAt, latency, "OK", metadata)],
  });
  if (outcome === "declined") {
    authorize("Failed", { result: "DECLINED" });
    move(new Failed({ ...base, reason: "Card issuer declined transaction: Insufficient funds", code: "INSUFFICIENT_FUNDS", failedAt: authAt }), authAt);
    return result;
  }
  if (outcome === "challenge") {
    authorize("RequiresAction", { result: "ACTION_REQUIRED" });
    move(new RequiresAction({
      ...base, paymentMethodToken: "tok_challenge", redirectUrl: `/otp-challenge?intent=${intentId}`, attemptCount: 1, actionAcquirerId: gateway,
    }), authAt);
    return result;
  }
  const gatewayTransactionId = gatewayRef(gateway, "ch");
  authorize("Authorized", { result: "APPROVED", gatewayTxId: gatewayTransactionId });
  const authorized = { ...base, gatewayTransactionId, acquirerId: gateway };
  move(new Authorized({ ...authorized, authorizedAt: authAt }), authAt);
  if (outcome === "authorized") return result;

  const settledAt = after(9 * minute);
  if (outcome === "cancelled") {
    const gatewayCancellationId = gatewayRef(gateway, "cancel");
    result.executions.push({ operation: "cancel", outcome: "Cancelled", at: settledAt, trace: [span(gateway, "Cancel", settledAt, latency, "OK", { result: "CANCELLED" })] });
    move(new Cancelled({ ...authorized, gatewayCancellationId, cancelledAt: settledAt }), settledAt);
    return result;
  }
  const captured = { ...authorized, gatewayCaptureId: gatewayRef(gateway, "cap") };
  const fee = amount * 3n / 100n;
  result.executions.push({ operation: "capture", outcome: "Captured", at: settledAt, trace: [span(gateway, "Capture", settledAt, latency, "OK", { result: "CAPTURED" })] });
  result.journals.push(new JournalTransaction({
    id: `capture_${intentId}`, intentId, description: "Customer payment settlement", timestamp: settledAt,
    postings: [
      { accountId: AccountId(accountingAccounts.escrow), direction: "DEBIT", amount },
      { accountId: AccountId(accountingAccounts.merchant), direction: "CREDIT", amount: MinorUnits(amount - fee) },
      { accountId: AccountId(accountingAccounts.fees), direction: "CREDIT", amount: MinorUnits(fee) },
    ],
  }));
  move(new Captured({ ...captured, capturedAt: settledAt }), settledAt);
  if (outcome === "captured") return result;

  const refundedAt = after(day);
  const refundAmount = MinorUnits(outcome === "refunded" ? amount : amount / 4n);
  const refund = { refundId: `ref_${hex()}`, gatewayRefundId: gatewayRef(gateway, "ref"), amount: refundAmount, createdAt: refundedAt };
  const journal = buildRefundTransaction({
    refundId: `refund_${refund.refundId}`, originalTransactionId: captured.gatewayCaptureId, intentId, refundAmount,
    originalGrossAmount: amount, totalPreviouslyRefunded: 0n, gatewayEscrowAccount: AccountId(accountingAccounts.escrow),
    merchantSettlementAccount: AccountId(accountingAccounts.merchant), platformFeeAccount: AccountId(accountingAccounts.fees),
  });
  if (Either.isLeft(journal)) throw new Error("Seeded refund is not balanced");
  result.journals.push(new JournalTransaction({ ...journal.right, timestamp: refundedAt }));
  result.executions.push({ operation: "refund", outcome: outcome === "refunded" ? "Refunded" : "PartiallyRefunded", at: refundedAt, trace: [span(gateway, "Refund", refundedAt, latency, "OK", { result: "REFUNDED" })] });
  const refundState = { ...captured, refundedAmount: refundAmount, refunds: [refund], refundedAt };
  move(outcome === "refunded" ? new Refunded(refundState) : new PartiallyRefunded(refundState), refundedAt);
  return result;
}

async function insertHistory(client: PoolClient, merchantId: string, payments: readonly SeededPayment[], live: ReadonlySet<string>) {
  const rows = (query: string, values: unknown[]) => client.query(query, [JSON.stringify(values)]);
  await client.query(
    `INSERT INTO payment_intents(id,merchant_id,amount,currency,status,state_json,created_at,updated_at)
     SELECT id,$2,amount,currency,status,state,created_at,updated_at FROM jsonb_to_recordset($1::jsonb)
       AS r(id text,amount numeric,currency text,status text,state text,created_at timestamptz,updated_at timestamptz)`,
    [JSON.stringify(payments.map(p => ({
      id: p.id, amount: p.state.amount.toString(), currency: p.currency, status: p.state._tag, state: serializeState(p.state),
      created_at: p.createdAt, updated_at: p.updatedAt,
    }))), merchantId]
  );
  await rows(
    `INSERT INTO payment_events(id,intent_id,event_type,payload_json,created_at,published_at)
     SELECT id,intent_id,event_type,payload,created_at,published_at FROM jsonb_to_recordset($1::jsonb)
       AS r(id text,intent_id text,event_type text,payload text,created_at timestamptz,published_at timestamptz)`,
    payments.flatMap(p => p.states.flatMap(({ state, at }) => {
      const type = state._tag === "RequiresPaymentMethod" ? "payment.created" : eventTypeForState(state);
      return type ? [{
        id: `evt_${hex()}`, intent_id: p.id, event_type: type, payload: JSON.stringify(serializeEventState(state)), created_at: at,
        // Events for the newest settled payments stay in the outbox so the worker delivers them for real.
        published_at: live.has(p.id) ? null : at,
      }] : [];
    }))
  );
  const journals = payments.flatMap(p => p.journals.map(journal => ({ journal, currency: p.currency })));
  await rows(
    `INSERT INTO journal_transactions(id,intent_id,description,posted_at)
     SELECT id,intent_id,description,posted_at FROM jsonb_to_recordset($1::jsonb) AS r(id text,intent_id text,description text,posted_at timestamptz)`,
    journals.map(({ journal }) => ({ id: journal.id, intent_id: journal.intentId, description: journal.description, posted_at: journal.timestamp }))
  );
  await rows(
    `INSERT INTO posting_lines(transaction_id,account_id,direction,amount)
     SELECT transaction_id,account_id,direction,amount FROM jsonb_to_recordset($1::jsonb)
       AS r(transaction_id text,account_id text,direction text,amount numeric)`,
    journals.flatMap(({ journal, currency }) => journal.postings.map(posting => ({
      transaction_id: journal.id, account_id: accountInCurrency(posting.accountId, currency), direction: posting.direction, amount: posting.amount.toString(),
    })))
  );
  await client.query(
    `INSERT INTO gateway_execution_logs(operation_id,merchant_id,intent_id,operation,outcome,trace,created_at)
     SELECT id,$2,intent_id,operation,outcome,trace,created_at FROM jsonb_to_recordset($1::jsonb)
       AS r(id text,intent_id text,operation text,outcome text,trace jsonb,created_at timestamptz)`,
    [JSON.stringify(payments.flatMap(p => p.executions.map(({ at, ...execution }) => ({ id: randomUUID(), intent_id: p.id, created_at: at, ...execution })))), merchantId]
  );
}

interface FeedRecord { intentId: string; acquirerTxId: string; grossAmount: string; feeAmount: string; currency: string; settledAt: string }

const settlementFeed = (payments: readonly SeededPayment[], currency: Currency): FeedRecord[] => payments.flatMap(p => {
  const capture = p.journals[0];
  if (!capture || p.currency !== currency || !("gatewayTransactionId" in p.state)) return [];
  return [{
    intentId: p.id, acquirerTxId: p.state.gatewayTransactionId, grossAmount: p.state.amount.toString(),
    feeAmount: (p.state.amount * 3n / 100n).toString(), currency, settledAt: capture.timestamp.toISOString(),
  }];
});

/** Close expired visitors. Their journals remain because the ledger is append-only. */
export async function closeExpiredSandboxes(client: Pool | PoolClient) {
  await client.query(`
    WITH expired AS (
      UPDATE demo_sandboxes SET closed_at=NOW() WHERE closed_at IS NULL AND expires_at<=NOW() RETURNING merchant_id
    ), endpoints AS (
      UPDATE webhook_endpoints w SET active=FALSE FROM expired WHERE w.merchant_id=expired.merchant_id
    )
    DELETE FROM dashboard_users u USING expired WHERE u.merchant_id=expired.merchant_id
  `);
}

export async function openSandbox(pool: Pool, db: Kysely<DatabaseSchema>, webhooks: Pick<WebhookService, "insertEndpoint">, limits: { dailyLimit: number; maxDatabaseMb: number }) {
  const merchantId = sandboxPrefix + randomBytes(8).toString("hex");
  const client = await pool.connect();
  let session: Awaited<ReturnType<typeof createSandboxSession>>;
  let payments: SeededPayment[];
  const now = Date.now();
  try {
    await client.query("BEGIN");
    // Serialize admission so concurrent visitors cannot exceed the daily limit. The count covers any
    // rolling 24 hours and lives in PostgreSQL, so restarts, Redis loss and extra processes do not reset it.
    await client.query("SELECT pg_advisory_xact_lock($1)", [sandboxLockId]);
    await closeExpiredSandboxes(client);
    const { rows } = await client.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM demo_sandboxes WHERE created_at>NOW()-INTERVAL '1 day'");
    if ((rows[0]?.count ?? 0) >= limits.dailyLimit) throw new HttpError(429, "demo_capacity_reached", "The demo has reached its daily limit. Please try again later.");
    if (limits.maxDatabaseMb > 0) {
      const { rows: [size] } = await client.query<{ mb: number }>("SELECT (pg_database_size(current_database())/1048576)::int AS mb");
      if (size!.mb >= limits.maxDatabaseMb) throw new HttpError(503, "demo_storage_full", "The demo has no space for new sandboxes. Please try again later.");
    }
    const expiresAt = new Date(now + sandboxHours * 60 * minute);
    await client.query("INSERT INTO demo_sandboxes(merchant_id,expires_at) VALUES ($1,$2)", [merchantId, expiresAt]);
    session = await createSandboxSession(client, merchantId, expiresAt);
    payments = scenarios.map((scenario, index) => seedPayment(scenario, index, now));
    const live = new Set(payments.filter(p => p.journals.length === 1).slice(-2).map(p => p.id));
    for (const url of ["demo-receiver:healthy", "demo-receiver:recovering", "demo-receiver:rejecting"]) {
      await webhooks.insertEndpoint(client, merchantId, url, new Date(now - 20 * day));
    }
    await insertHistory(client, merchantId, payments, live);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  // Both reports come from the real matching engine. The USD feed contains deliberate faults.
  const window = { start: new Date(now - 15 * day).toISOString(), end: new Date(now).toISOString() };
  const usd = settlementFeed(payments, "USD");
  usd.pop();
  usd[0]!.grossAmount = (BigInt(usd[0]!.grossAmount) - 500n).toString();
  usd[1]!.feeAmount = (BigInt(usd[1]!.feeAmount) + 25n).toString();
  usd.push({ ...usd[2]!, intentId: "pi_not_in_ledger", acquirerTxId: "stripe_ch_unknown", grossAmount: "3300", feeAmount: "99" });
  await recordReconciliation(pool, db, merchantId, { settlementRecords: settlementFeed(payments, "EUR"), window });
  await recordReconciliation(pool, db, merchantId, { settlementRecords: usd, window });
  return session;
}
