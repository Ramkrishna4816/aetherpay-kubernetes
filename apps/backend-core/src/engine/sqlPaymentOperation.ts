import { createHash, randomUUID } from "node:crypto";
import { Effect } from "effect";
import { type Kysely, sql } from "kysely";
import { PaymentIntentId } from "../domain/paymentIntent.js";
import type { DatabaseSchema, PaymentOperationsTable } from "../ledger/schema.js";
import { GatewayError, IntentNotFoundError } from "./algebra.js";
import { IdempotencyConflictError } from "./idempotency.js";
import type { serializePaymentIntent } from "./paymentIntentRepository.js";

interface OperationRequest {
  merchantId: string;
  key: string;
  kind: PaymentOperationsTable["kind"];
  intentId?: string;
  fingerprint: string;
  /** Validated inputs, stored so the operation can be resumed without its original client. */
  requestJson?: string;
}

export interface SqlPaymentOperationContext {
  db: Kysely<DatabaseSchema>;
  operationId: string;
  committedState: ReturnType<typeof serializePaymentIntent> | null;
  storedGatewayResult: unknown;
  gateway: <T>(execute: () => Promise<T>, simulateLostReply?: boolean) => Promise<T>;
  gatewayEffect: <T>(execute: () => Effect.Effect<T, GatewayError>, simulateLostReply?: boolean) => Effect.Effect<T, GatewayError>;
}

const isDefiniteFailure = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error &&
  (error._tag === "InvalidStateTransitionError" ||
   error._tag === "IntentNotFoundError" ||
   error._tag === "RefundLimitExceededError" ||
   (error._tag === "GatewayError" && "code" in error &&
    ["CAPTURE_FAILED", "CANCEL_FAILED", "REFUND_FAILED", "UNKNOWN_ACQUIRER"].includes(String(error.code))));

export const runSqlPaymentOperation = <T>(
  db: Kysely<DatabaseSchema>,
  request: OperationRequest,
  execute: (context: SqlPaymentOperationContext) => Promise<T>,
): Promise<T> => db.connection().execute(async connection => {
  if (request.intentId) {
    const owned = await connection.selectFrom("payment_intents").select("id")
      .where("id", "=", request.intentId).where("merchant_id", "=", request.merchantId).executeTakeFirst();
    if (!owned) throw new IntentNotFoundError({ intentId: PaymentIntentId(request.intentId) });
  }

  const lockKey = request.intentId
    ? `aetherpay:intent:${request.intentId}`
    : `aetherpay:operation:${JSON.stringify([request.merchantId, request.kind, request.key])}`;
  const claimed = await sql<{ locked: boolean }>`SELECT pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) AS locked`.execute(connection);
  const conflict = (message: string) => new IdempotencyConflictError({ key: request.key, message });
  if (!claimed.rows[0]?.locked) throw conflict("A payment operation is already in progress. Retry with the same key.");

  try {
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([request.intentId ?? null, request.fingerprint])).digest("hex");
    const findRequest = () => connection.selectFrom("payment_operations").selectAll()
      .where("merchant_id", "=", request.merchantId)
      .where("kind", "=", request.kind)
      .where("idempotency_key", "=", request.key).executeTakeFirst();
    let operation = await findRequest();
    if (operation && operation.fingerprint !== fingerprint) {
      throw conflict("Idempotency key was already used with a different request.");
    }
    if (operation?.status === "COMPLETED" && operation.response_json !== null) {
      return JSON.parse(operation.response_json) as T;
    }

    if (request.intentId) {
      const unresolved = await connection.selectFrom("payment_operations").select("id")
        .where("intent_id", "=", request.intentId)
        .where("status", "in", ["PENDING", "UNKNOWN", "COMMITTED"]).executeTakeFirst();
      if (unresolved && unresolved.id !== operation?.id) {
        throw conflict("An earlier operation is unresolved. Retry that operation with its original key.");
      }
    }

    if (!operation) {
      operation = await connection.insertInto("payment_operations").values({
        id: randomUUID(),
        merchant_id: request.merchantId,
        intent_id: request.intentId ?? null,
        kind: request.kind,
        idempotency_key: request.key,
        fingerprint,
        status: "PENDING",
        gateway_result: null,
        committed_state: null,
        response_json: null,
        request_json: request.requestJson ?? null,
      }).onConflict(oc => oc.columns(["merchant_id", "kind", "idempotency_key"]).doNothing())
        .returningAll().executeTakeFirst();
      if (!operation) {
        // A request using this key for another intent won the unique-key check.
        throw conflict("Idempotency key was already used with a different request.");
      }
    }

    const operationId = operation.id;
    let gatewayResult = operation.gateway_result;
    const update = () => connection.updateTable("payment_operations").where("id", "=", operationId);
    if (operation.status === "FAILED") {
      await update().set({ status: "PENDING", updated_at: new Date() }).execute();
    }

    const gateway = async <A>(dispatch: () => Promise<A>, simulateLostReply = false): Promise<A> => {
      if (gatewayResult !== null) return JSON.parse(gatewayResult) as A;
      // Record uncertainty before dispatch and persist the simulator's reply before returning it.
      await update().set({ status: "UNKNOWN", updated_at: new Date() }).execute();
      const result = await dispatch();
      gatewayResult = JSON.stringify(result);
      if (gatewayResult === undefined) throw new Error("Simulated gateway returned no result");
      await update().set({ gateway_result: gatewayResult, updated_at: new Date() }).execute();
      if (simulateLostReply) {
        throw new GatewayError({ code: "OUTCOME_UNKNOWN", message: "The simulated gateway reply was interrupted. Retry with the original key." });
      }
      return result;
    };

    const gatewayEffect = <A>(dispatch: () => Effect.Effect<A, GatewayError>, simulateLostReply = false) =>
      Effect.tryPromise({
        try: () => gateway(async () => {
          const outcome = await Effect.runPromise(Effect.either(dispatch()));
          if (outcome._tag === "Left") throw outcome.left;
          return outcome.right;
        }, simulateLostReply),
        catch: cause => cause instanceof GatewayError
          ? cause
          : new GatewayError({ code: "OUTCOME_UNKNOWN", message: "The gateway outcome is pending recovery. Retry with the original key." }),
      });

    try {
      const response = await execute({
        db: connection,
        operationId,
        committedState: operation.committed_state === null ? null : JSON.parse(operation.committed_state),
        storedGatewayResult: gatewayResult === null ? null : JSON.parse(gatewayResult),
        gateway,
        gatewayEffect,
      });
      await update().set({
        status: "COMPLETED", response_json: JSON.stringify(response), updated_at: new Date(),
      }).execute();
      return response;
    } catch (error) {
      if (isDefiniteFailure(error) && gatewayResult === null) {
        await update().set({ status: "FAILED", updated_at: new Date() })
          .where("committed_state", "is", null).execute();
      }
      throw error;
    }
  } finally {
    await sql`SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(connection);
  }
});
