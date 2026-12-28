import { Effect, Data } from "effect";
import { Kysely } from "kysely";
import { DatabaseSchema } from "../ledger/schema.js";
import { JournalTransaction } from "../ledger/types.js";
import { validateJournalTransaction } from "../ledger/engine.js";
import { accountInCurrency } from "../ledger/accounts.js";
import { paymentEventInsertValues, type PaymentEvent } from "../events.js";
import {
  Currency,
  Failed,
  PaymentIntentId,
  PaymentIntentState,
  Processing,
  RequiresAction,
  RequiresPaymentMethod,
  Authorized,
  Captured,
  Cancelled,
  PartiallyRefunded,
  Refunded,
  MinorUnits,
} from "../domain/paymentIntent.js";

export class PaymentIntentPersistenceError extends Data.TaggedError("PaymentIntentPersistenceError")<{
  readonly operation: string;
  readonly message: string;
}> {}

export const serializeState = (state: PaymentIntentState): string => JSON.stringify({
  ...state,
  amount: state.amount.toString(),
  ...(state._tag === "RequiresPaymentMethod" ? { createdAt: state.createdAt.toISOString() } : {}),
  ...(state._tag === "Processing" ? { startedAt: state.startedAt.toISOString() } : {}),
  ...(state._tag === "Authorized" ? { authorizedAt: state.authorizedAt.toISOString() } : {}),
  ...(state._tag === "Captured" ? { capturedAt: state.capturedAt.toISOString() } : {}),
  ...(state._tag === "Cancelled" ? { cancelledAt: state.cancelledAt.toISOString() } : {}),
  ...(state._tag === "PartiallyRefunded" || state._tag === "Refunded" ? {
    refundedAmount: state.refundedAmount.toString(),
    refunds: state.refunds.map((r) => ({ ...r, amount: r.amount.toString(), createdAt: r.createdAt.toISOString() })),
    refundedAt: state.refundedAt.toISOString(),
  } : {}),
  ...(state._tag === "Failed" ? { failedAt: state.failedAt.toISOString() } : {}),
});

export const deserializeState = (json: string): PaymentIntentState => {
  const raw = JSON.parse(json) as Record<string, unknown>;
  const base = {
    intentId: raw.intentId as PaymentIntentId,
    amount: MinorUnits(BigInt(raw.amount as string)),
    currency: raw.currency as Currency,
  };

  switch (raw._tag) {
    case "RequiresPaymentMethod":
      return new RequiresPaymentMethod({ ...base, createdAt: new Date(raw.createdAt as string) });
    case "Processing":
      return new Processing({
        ...base,
        paymentMethodToken: raw.paymentMethodToken as string,
        attemptCount: raw.attemptCount as number,
        startedAt: new Date(raw.startedAt as string),
        ...(typeof raw.actionAcquirerId === "string" ? { actionAcquirerId: raw.actionAcquirerId } : {}),
      });
    case "RequiresAction":
      return new RequiresAction({
        ...base,
        paymentMethodToken: raw.paymentMethodToken as string,
        redirectUrl: raw.redirectUrl as string,
        attemptCount: raw.attemptCount as number,
        ...(typeof raw.actionAcquirerId === "string" ? { actionAcquirerId: raw.actionAcquirerId } : {}),
      });
    case "Authorized":
      return new Authorized({
        ...base,
        gatewayTransactionId: raw.gatewayTransactionId as string,
        acquirerId: raw.acquirerId as string,
        authorizedAt: new Date(raw.authorizedAt as string),
      });
    case "Cancelled":
      return new Cancelled({
        ...base,
        gatewayTransactionId: raw.gatewayTransactionId as string,
        gatewayCancellationId: raw.gatewayCancellationId as string,
        acquirerId: raw.acquirerId as string,
        cancelledAt: new Date(raw.cancelledAt as string),
      });
    case "Captured":
      return new Captured({
        ...base,
        gatewayTransactionId: raw.gatewayTransactionId as string,
        gatewayCaptureId: raw.gatewayCaptureId as string,
        acquirerId: raw.acquirerId as string,
        capturedAt: new Date(raw.capturedAt as string),
      });
    case "Succeeded": {
      // Sprint-1 compatibility: Succeeded represented an already-settled payment.
      const gatewayTransactionId = raw.gatewayTransactionId as string;
      return new Captured({
        ...base,
        gatewayTransactionId,
        gatewayCaptureId: `legacy_${gatewayTransactionId}`,
        acquirerId: gatewayTransactionId.split("_")[0]?.toUpperCase() || "UNKNOWN",
        capturedAt: new Date(raw.settledAt as string),
      });
    }
    case "PartiallyRefunded":
      return new PartiallyRefunded({
        ...base,
        gatewayTransactionId: raw.gatewayTransactionId as string,
        gatewayCaptureId: raw.gatewayCaptureId as string,
        acquirerId: raw.acquirerId as string,
        refundedAmount: MinorUnits(BigInt(raw.refundedAmount as string)),
        refunds: ((raw.refunds as any[]) ?? []).map((r) => ({
          refundId: r.refundId as string,
          gatewayRefundId: r.gatewayRefundId as string,
          amount: MinorUnits(BigInt(r.amount as string)),
          createdAt: new Date(r.createdAt as string),
        })),
        refundedAt: new Date(raw.refundedAt as string),
      });
    case "Refunded":
      return new Refunded({
        ...base,
        gatewayTransactionId: raw.gatewayTransactionId as string,
        gatewayCaptureId: raw.gatewayCaptureId as string,
        acquirerId: raw.acquirerId as string,
        refundedAmount: MinorUnits(BigInt(raw.refundedAmount as string)),
        refunds: ((raw.refunds as any[]) ?? []).map((r) => ({
          refundId: r.refundId as string,
          gatewayRefundId: r.gatewayRefundId as string,
          amount: MinorUnits(BigInt(r.amount as string)),
          createdAt: new Date(r.createdAt as string),
        })),
        refundedAt: new Date(raw.refundedAt as string),
      });
    case "Failed":
      return new Failed({
        ...base,
        reason: raw.reason as string,
        code: raw.code as string,
        failedAt: new Date(raw.failedAt as string),
      });
    default:
      throw new Error(`Unknown payment intent state: ${String(raw._tag)}`);
  }
};

export interface PaymentIntentRepository {
  create: (intent: RequiresPaymentMethod, merchantId?: string) => Effect.Effect<void, PaymentIntentPersistenceError>;
  get: (id: PaymentIntentId, merchantId?: string) => Effect.Effect<PaymentIntentState | null, PaymentIntentPersistenceError>;
  set: (id: PaymentIntentId, state: PaymentIntentState, event?: PaymentEvent, journals?: readonly JournalTransaction[], expectedState?: PaymentIntentState) => Effect.Effect<void, PaymentIntentPersistenceError>;
}

export const makeSqlPaymentIntentRepository = (
  db: Kysely<DatabaseSchema>,
  operationId?: string
): PaymentIntentRepository => ({
  create: (intent, merchantId = "demo") =>
    Effect.tryPromise({
      try: async () => {
        await db.transaction().execute(async trx => {
        await trx.insertInto("payment_intents").values({
          id: intent.intentId, merchant_id: merchantId, amount: intent.amount.toString(), currency: intent.currency,
          status: intent._tag, state_json: serializeState(intent), created_at: intent.createdAt, updated_at: intent.createdAt,
        }).execute();
        const event: PaymentEvent = {
          id: `evt_${intent.intentId}_created`, type: "payment.created", intentId: intent.intentId,
          createdAt: intent.createdAt, data: JSON.parse(serializeState(intent)) as Record<string, unknown>,
        };
        await trx.insertInto("payment_events").values(paymentEventInsertValues(event)).execute();
        if (operationId) {
          const checkpoint = await trx.updateTable("payment_operations").set({
            intent_id: intent.intentId, status: "COMMITTED",
            committed_state: JSON.stringify(serializePaymentIntent(intent)), updated_at: new Date(),
          }).where("id", "=", operationId).where("merchant_id", "=", merchantId)
            .where("kind", "=", "create").executeTakeFirst();
          if (checkpoint.numUpdatedRows !== 1n) throw new Error("Payment operation checkpoint missing");
        }
      });
      },
      catch: (err) => new PaymentIntentPersistenceError({ operation: "CREATE", message: String(err) }),
    }),

  get: (id, merchantId) =>
    Effect.tryPromise({
      try: async () => {
        let query = db
          .selectFrom("payment_intents")
          .select(["state_json"])
          .where("id", "=", id);
        if (merchantId !== undefined) query = query.where("merchant_id", "=", merchantId);
        const row = await query.executeTakeFirst();
        return row ? deserializeState(row.state_json) : null;
      },
      catch: (err) => new PaymentIntentPersistenceError({ operation: "GET", message: String(err) }),
    }),

  set: (id, state, event, journals = [], expectedState) =>
    Effect.tryPromise({
      try: async () => {
        await db.transaction().execute(async trx => {
          const row = await trx.selectFrom("payment_intents").select(["state_json", "currency", "merchant_id"])
            .where("id", "=", id).forUpdate().executeTakeFirst();
          if (!row) throw new Error(`Payment intent ${id} does not exist`);
          if (expectedState && serializeState(deserializeState(row.state_json)) !== serializeState(expectedState)) {
            throw new Error("Concurrent payment modification: stale state rejected");
          }
          for (const journal of journals) {
            if (journal.intentId !== id || validateJournalTransaction(journal)._tag === "Left" || journal.postings.length < 2) {
              throw new Error("Invalid payment journal");
            }
            await trx.insertInto("journal_transactions").values({
              id: journal.id, intent_id: id, description: journal.description, posted_at: journal.timestamp,
            }).execute();
            await trx.insertInto("posting_lines").values(journal.postings.map(p => ({
              transaction_id: journal.id, account_id: accountInCurrency(p.accountId, row.currency), direction: p.direction, amount: p.amount.toString(),
            }))).execute();
          }
          const result = await trx.updateTable("payment_intents").set({
            status: state._tag, state_json: serializeState(state), updated_at: new Date(),
          }).where("id", "=", id).executeTakeFirst();
          if (Number(result.numUpdatedRows) !== 1) throw new Error(`Payment intent ${id} does not exist`);
          if (event) {
            await trx.insertInto("payment_events").values(paymentEventInsertValues(event))
              .onConflict(oc => oc.column("id").doNothing()).execute();
          }
          if (operationId && state._tag !== "Processing") {
            const checkpoint = await trx.updateTable("payment_operations").set({
              status: "COMMITTED", committed_state: JSON.stringify(serializePaymentIntent(state)), updated_at: new Date(),
            }).where("id", "=", operationId).where("intent_id", "=", id)
              .where("merchant_id", "=", row.merchant_id).executeTakeFirst();
            if (checkpoint.numUpdatedRows !== 1n) throw new Error("Payment operation checkpoint missing");
          }
        });
      },
      catch: (err) => new PaymentIntentPersistenceError({ operation: "SET", message: String(err) }),
    }),
});

export const serializePaymentIntent = (state: PaymentIntentState) => ({
  id: state.intentId,
  status: state._tag,
  amount: state.amount.toString(),
  currency: state.currency,
  ...(state._tag === "RequiresPaymentMethod" ? { createdAt: state.createdAt.toISOString() } : {}),
  ...(state._tag === "Processing"
    ? { attemptCount: state.attemptCount, startedAt: state.startedAt.toISOString() }
    : {}),
  ...(state._tag === "RequiresAction"
    ? { redirectUrl: state.redirectUrl, attemptCount: state.attemptCount }
    : {}),
  ...(state._tag === "Authorized"
    ? { gatewayTransactionId: state.gatewayTransactionId, acquirerId: state.acquirerId, authorizedAt: state.authorizedAt.toISOString() }
    : {}),
  ...(state._tag === "Captured"
    ? { gatewayTransactionId: state.gatewayTransactionId, gatewayCaptureId: state.gatewayCaptureId, acquirerId: state.acquirerId, capturedAt: state.capturedAt.toISOString() }
    : {}),
  ...(state._tag === "Cancelled"
    ? { gatewayTransactionId: state.gatewayTransactionId, gatewayCancellationId: state.gatewayCancellationId, acquirerId: state.acquirerId, cancelledAt: state.cancelledAt.toISOString() }
    : {}),
  ...(state._tag === "PartiallyRefunded" || state._tag === "Refunded"
    ? { gatewayTransactionId: state.gatewayTransactionId, gatewayCaptureId: state.gatewayCaptureId, acquirerId: state.acquirerId, refundedAmount: state.refundedAmount.toString(), refunds: state.refunds.map((r) => ({ ...r, amount: r.amount.toString(), createdAt: r.createdAt.toISOString() })), refundedAt: state.refundedAt.toISOString() }
    : {}),
  ...(state._tag === "Failed"
    ? { reason: state.reason, code: state.code, failedAt: state.failedAt.toISOString() }
    : {}),
});

export const createPaymentIntent = (params: {
  id: PaymentIntentId;
  amount: bigint;
  currency: Currency;
}): RequiresPaymentMethod =>
  new RequiresPaymentMethod({
    intentId: params.id,
    amount: MinorUnits(params.amount),
    currency: params.currency,
    createdAt: new Date(),
  });
