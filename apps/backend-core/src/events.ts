import { randomUUID } from "node:crypto";
import { Effect, Data } from "effect";
import { Kysely, sql } from "kysely";
import { DatabaseSchema } from "./ledger/schema.js";
import { PaymentIntentId, PaymentIntentState } from "./domain/paymentIntent.js";

export const PAYMENT_EVENT_TYPES = [
  "payment.created",
  "payment.authorized",
  "payment.captured",
  "payment.cancelled",
  "payment.partially_refunded",
  "payment.refunded",
  "payment.failed",
] as const;
export type PaymentEventType = typeof PAYMENT_EVENT_TYPES[number];

export interface PaymentEvent {
  readonly id: string;
  readonly type: PaymentEventType;
  readonly intentId: PaymentIntentId;
  readonly createdAt: Date;
  readonly data: Record<string, unknown>;
}

export const eventTypeForState = (state: PaymentIntentState): PaymentEventType | null => {
  switch (state._tag) {
    case "Authorized": return "payment.authorized";
    case "Captured": return "payment.captured";
    case "Cancelled": return "payment.cancelled";
    case "PartiallyRefunded": return "payment.partially_refunded";
    case "Refunded": return "payment.refunded";
    case "Failed": return "payment.failed";
    default: return null;
  }
};

export const buildPaymentEvent = (
  state: PaymentIntentState,
  type: PaymentEventType = eventTypeForState(state) ?? "payment.failed"
): PaymentEvent => ({
  id: `evt_${randomUUID().replaceAll("-", "")}`,
  type,
  intentId: state.intentId,
  createdAt: new Date(),
  data: serializeEventState(state),
});

export const buildLifecycleEvent = (state: PaymentIntentState): PaymentEvent | null => {
  const type = eventTypeForState(state);
  return type ? buildPaymentEvent(state, type) : null;
};

export const serializeEventState = (state: PaymentIntentState): Record<string, unknown> => {
  const base = { intentId: state.intentId, amount: state.amount.toString(), currency: state.currency, status: state._tag };
  switch (state._tag) {
    case "Authorized": return { ...base, gatewayTransactionId: state.gatewayTransactionId, acquirerId: state.acquirerId, authorizedAt: state.authorizedAt.toISOString() };
    case "Captured": return { ...base, gatewayTransactionId: state.gatewayTransactionId, gatewayCaptureId: state.gatewayCaptureId, acquirerId: state.acquirerId, capturedAt: state.capturedAt.toISOString() };
    case "Cancelled": return { ...base, gatewayTransactionId: state.gatewayTransactionId, gatewayCancellationId: state.gatewayCancellationId, acquirerId: state.acquirerId, cancelledAt: state.cancelledAt.toISOString() };
    case "PartiallyRefunded":
    case "Refunded": return { ...base, gatewayTransactionId: state.gatewayTransactionId, gatewayCaptureId: state.gatewayCaptureId, acquirerId: state.acquirerId, refundedAmount: state.refundedAmount.toString(), refunds: state.refunds.map(r => ({ ...r, amount: r.amount.toString(), createdAt: r.createdAt.toISOString() })), refundedAt: state.refundedAt.toISOString() };
    case "Failed": return { ...base, reason: state.reason, code: state.code, failedAt: state.failedAt.toISOString() };
    default: return base;
  }
};

export class EventPersistenceError extends Data.TaggedError("EventPersistenceError")<{
  readonly operation: string;
  readonly message: string;
}> {}

export interface EventRepository {
  append: (event: PaymentEvent) => Effect.Effect<void, EventPersistenceError>;
  listPending: (limit: number) => Effect.Effect<PaymentEvent[], EventPersistenceError>;
  markPublished: (id: string) => Effect.Effect<void, EventPersistenceError>;
}

export const paymentEventInsertValues = (event: PaymentEvent) => ({
  id: event.id,
  intent_id: event.intentId,
  event_type: event.type,
  payload_json: JSON.stringify(event.data),
  // Subscription eligibility compares this timestamp with webhook_endpoints.created_at.
  created_at: sql<Date>`statement_timestamp()`,
  published_at: null,
});

export const makeSqlEventRepository = (db: Kysely<DatabaseSchema>): EventRepository => ({
  append: (event) => Effect.tryPromise({
    try: async () => {
      await db.insertInto("payment_events").values(paymentEventInsertValues(event))
        .onConflict(oc => oc.column("id").doNothing()).execute();
    },
    catch: err => new EventPersistenceError({ operation: "APPEND", message: String(err) }),
  }),
  listPending: (limit) => Effect.tryPromise({
    try: async () => {
      const rows = await db.selectFrom("payment_events").selectAll().where("published_at", "is", null).orderBy("created_at", "asc").limit(limit).execute();
      return rows.map(row => ({ id: row.id, type: row.event_type as PaymentEventType, intentId: row.intent_id as PaymentIntentId, createdAt: row.created_at, data: JSON.parse(row.payload_json) as Record<string, unknown> }));
    },
    catch: err => new EventPersistenceError({ operation: "LIST_PENDING", message: String(err) }),
  }),
  markPublished: (id) => Effect.tryPromise({
    try: async () => { await db.updateTable("payment_events").set({ published_at: sql<Date>`statement_timestamp()` }).where("id", "=", id).execute(); },
    catch: err => new EventPersistenceError({ operation: "MARK_PUBLISHED", message: String(err) }),
  }),
});
