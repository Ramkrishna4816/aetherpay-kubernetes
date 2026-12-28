import { randomUUID } from "node:crypto";
import { Effect, Layer, Data } from "effect";
import type { RedisClient } from "../redisClient.js";
import {
  EngineF,
  EnginePersistenceError,
  LockAcquisitionError,
  LedgerEntry,
  GatewayAuthRequest,
  GatewayAuthResponse,
  GatewayCaptureRequest,
  GatewayCaptureResponse,
  GatewayCancelRequest,
  GatewayCancelResponse,
  GatewayRefundRequest,
  GatewayRefundResponse,
  GatewayError,
} from "./algebra.js";
import { PaymentIntentId, PaymentIntentState } from "../domain/paymentIntent.js";
import { PaymentIntentRepository } from "./paymentIntentRepository.js";
import { LedgerRepositoryApi } from "../ledger/repository.js";
import { JournalTransaction } from "../ledger/types.js";
import { AccountId } from "../ledger/types.js";
import { MinorUnits } from "../domain/paymentIntent.js";
import { buildLifecycleEvent } from "../events.js";

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export class RedisConfig extends Data.TaggedClass("RedisConfig")<{
  readonly host: string;
  readonly port: number;
}> {}

/**
 * Canonical payment engine interpreter:
 * - An optional outer SQL operation owns locking for HTTP payment operations.
 * - Legacy callers may use Redis locking.
 * - PostgreSQL owns payment-intent state.
 * - PostgreSQL owns the canonical double-entry ledger.
 * - The gateway dispatcher remains injectable for routing/failover tests.
 */
export const makeRedisEngineLayer = (
  redisClient: RedisClient,
  gatewayDispatcher: (req: GatewayAuthRequest) => Effect.Effect<GatewayAuthResponse, GatewayError>,
  captureDispatcher: (req: GatewayCaptureRequest) => Effect.Effect<GatewayCaptureResponse, GatewayError>,
  cancelDispatcher: (req: GatewayCancelRequest) => Effect.Effect<GatewayCancelResponse, GatewayError>,
  paymentRepository: PaymentIntentRepository,
  _ledgerRepository: LedgerRepositoryApi,
  refundDispatcher: (req: GatewayRefundRequest) => Effect.Effect<GatewayRefundResponse, GatewayError>,
  operationHasSqlLock = false,
) => {
  const lockTokens = new Map<string, string>();
  // Scoped to one request interpreter. Journal writes become visible only with state + event.
  const pendingJournals: JournalTransaction[] = [];
  const observedStates = new Map<PaymentIntentId, PaymentIntentState>();

  return Layer.succeed(
    EngineF,
    EngineF.of({
      acquireLock: (key: string, ttlMs: number) =>
        operationHasSqlLock ? Effect.succeed(true) : Effect.tryPromise({
          try: async () => {
            const token = randomUUID();
            const result = await redisClient.set(key, token, "PX", ttlMs, "NX");
            if (result === "OK") lockTokens.set(key, token);
            return result === "OK";
          },
          catch: (error) =>
            new LockAcquisitionError({
              key,
              message: `Redis connection error while acquiring lock: ${String(error)}`,
            }),
        }),

      releaseLock: (key: string) =>
        Effect.tryPromise(async () => {
          const token = lockTokens.get(key);
          if (!token) return;
          try {
            await redisClient.eval(RELEASE_LOCK_LUA, 1, key, token);
          } finally {
            lockTokens.delete(key);
          }
        }).pipe(Effect.catchAll(() => Effect.void)),

      getState: (id: PaymentIntentId) =>
        paymentRepository.get(id).pipe(
          Effect.tap(state => Effect.sync(() => { if (state) observedStates.set(id, state); })),
          Effect.mapError((error) =>
            new EnginePersistenceError({ operation: "GET_INTENT", message: error.message })
          )
        ),

      setState: (id: PaymentIntentId, state: PaymentIntentState) =>
        paymentRepository.set(id, state, buildLifecycleEvent(state) ?? undefined, [...pendingJournals], observedStates.get(id)).pipe(
          Effect.tap(() => Effect.sync(() => { pendingJournals.length = 0; observedStates.set(id, state); })),
          Effect.mapError((error) =>
            new EnginePersistenceError({ operation: "SET_INTENT", message: error.message })
          )
        ),

      recordJournalEntry: (entry: LedgerEntry) => {
        const feeAmount = entry.feeAmount ?? MinorUnits(0n);
        const merchantNet = entry.amount - feeAmount;
        const postings = [
          {
            accountId: AccountId(entry.debitAccount),
            direction: "DEBIT" as const,
            amount: MinorUnits(entry.amount as bigint),
          },
          {
            accountId: AccountId(entry.creditAccount),
            direction: "CREDIT" as const,
            amount: MinorUnits(merchantNet as bigint),
          },
        ];
        if (feeAmount > 0n && entry.feeAccount) {
          postings.push({
            accountId: AccountId(entry.feeAccount),
            direction: "CREDIT" as const,
            amount: MinorUnits(feeAmount as bigint),
          });
        }

        const transaction = new JournalTransaction({
          id: entry.id,
          intentId: entry.intentId,
          description: "Customer payment settlement",
          postings,
          timestamp: entry.timestamp,
        });
        return Effect.sync(() => { pendingJournals.push(transaction); });
      },

      dispatchGatewayAuth: gatewayDispatcher,
      dispatchGatewayCapture: captureDispatcher,
      dispatchGatewayCancel: cancelDispatcher,
      dispatchGatewayRefund: refundDispatcher,
      recordRefundTransaction: (transaction: JournalTransaction) =>
        Effect.sync(() => { pendingJournals.push(transaction); }),
    })
  );
};
