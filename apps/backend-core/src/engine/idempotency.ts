import { createHash } from "node:crypto";
import { Effect, Data } from "effect";
import type { RedisClient } from "../redisClient.js";

export class IdempotencyConflictError extends Data.TaggedError("IdempotencyConflictError")<{
  readonly key: string;
  readonly message: string;
}> {}

export interface IdempotencyRecord<T> {
  readonly status: "IN_FLIGHT" | "COMPLETED";
  readonly fingerprint: string;
  readonly response?: T;
}

const fingerprintValue = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const BIGINT_MARKER = "__aetherpay_bigint__";

const serializeRecord = (value: unknown): string =>
  JSON.stringify(value, (_key, currentValue) =>
    typeof currentValue === "bigint"
      ? { [BIGINT_MARKER]: currentValue.toString() }
      : currentValue
  );

const deserializeRecord = <T>(value: string): T =>
  JSON.parse(value, (_key, currentValue) => {
    if (
      currentValue &&
      typeof currentValue === "object" &&
      BIGINT_MARKER in currentValue
    ) {
      const encoded = (currentValue as Record<string, unknown>)[BIGINT_MARKER];
      if (typeof encoded === "string") return BigInt(encoded);
    }
    return currentValue;
  }) as T;

/**
 * Caches successful operations within a Redis TTL; this is not an exactly-once guarantee.
 *
 * The Redis SET NX result is checked atomically so two concurrent requests
 * cannot both enter the action after observing an empty key.
 */
export const withIdempotency = <T, E, R>(
  redisClient: RedisClient,
  idempotencyKey: string,
  ttlSeconds: number,
  action: Effect.Effect<T, E, R>,
  requestFingerprint = ""
): Effect.Effect<T, E | IdempotencyConflictError, R> =>
  Effect.gen(function* () {
    const redisKey = `idempotency:${idempotencyKey}`;
    const fingerprint = fingerprintValue(requestFingerprint);

    const raw = yield* Effect.promise(() => redisClient.get(redisKey));
    if (raw) {
      const record = deserializeRecord<IdempotencyRecord<T>>(raw);

      if (record.fingerprint !== fingerprint) {
        return yield* Effect.fail(
          new IdempotencyConflictError({
            key: idempotencyKey,
            message: "Idempotency key was already used with a different request.",
          })
        );
      }

      if (record.status === "COMPLETED" && record.response !== undefined) {
        return record.response;
      }

      return yield* Effect.fail(
        new IdempotencyConflictError({
          key: idempotencyKey,
          message: "Request with this idempotency key is already processing.",
        })
      );
    }

    const claimed = yield* Effect.promise(() =>
      redisClient.set(
        redisKey,
        serializeRecord({ status: "IN_FLIGHT", fingerprint }),
        "EX",
        ttlSeconds,
        "NX"
      )
    );

    if (claimed !== "OK") {
      const winner = yield* Effect.promise(() => redisClient.get(redisKey));
      if (winner) {
        const record = deserializeRecord<IdempotencyRecord<T>>(winner);
        if (record.fingerprint !== fingerprint) {
          return yield* Effect.fail(
            new IdempotencyConflictError({
              key: idempotencyKey,
              message: "Idempotency key was already used with a different request.",
            })
          );
        }
      }

      return yield* Effect.fail(
        new IdempotencyConflictError({
          key: idempotencyKey,
          message: "Request with this idempotency key is already processing.",
        })
      );
    }

    const result = yield* action.pipe(
      Effect.tapError(() => Effect.promise(() => redisClient.del(redisKey)))
    );

    yield* Effect.promise(() =>
      redisClient.set(
        redisKey,
        serializeRecord({ status: "COMPLETED", fingerprint, response: result }),
        "EX",
        ttlSeconds
      )
    );

    return result;
  });
