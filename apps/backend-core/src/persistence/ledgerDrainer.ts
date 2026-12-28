import { Effect, Context, Data, Schedule } from "effect";
import type { RedisClient } from "../redisClient.js";
import type { Pool, PoolClient } from "pg";
import { accountInCurrency, isAccountingCurrency } from "../ledger/accounts.js";
import {
  OUTBOX_STREAM_KEY,
  DRAINER_CONSUMER_GROUP,
  LedgerOutboxEvent,
} from "./outboxStream.js";

export interface DrainerConfig {
  readonly streamKey: string;
  readonly groupName: string;
  readonly consumerName: string;
  readonly batchSize: number;
  readonly blockTimeoutMs: number;
  /** Minimum idle time before a pending message may be reclaimed by another worker. */
  readonly claimIdleMs: number;
}

export const DEAD_LETTER_STREAM_KEY = "stream:ledger_outbox:dead_letter";

export const DEFAULT_DRAINER_CONFIG: DrainerConfig = {
  streamKey: OUTBOX_STREAM_KEY,
  groupName: DRAINER_CONSUMER_GROUP,
  consumerName: process.env.AETHERPAY_WORKER_ID
    ? `drainer_worker_${process.env.AETHERPAY_WORKER_ID}`
    : `drainer_worker_${process.pid}`,
  batchSize: Math.min(200, Math.max(1, Number(process.env.AETHERPAY_DRAINER_BATCH_SIZE ?? 50))),
  blockTimeoutMs: Math.min(5000, Math.max(100, Number(process.env.AETHERPAY_DRAINER_BLOCK_MS ?? 2000))),
  claimIdleMs: Math.max(1000, Number(process.env.AETHERPAY_DRAINER_CLAIM_IDLE_MS ?? 30_000)),
};

export class DrainerPersistenceError extends Data.TaggedError("DrainerPersistenceError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class LedgerDrainerService extends Context.Tag("LedgerDrainerService")<
  LedgerDrainerService,
  {
    readonly initGroup: () => Effect.Effect<void, DrainerPersistenceError>;
    readonly drainBatch: () => Effect.Effect<number, DrainerPersistenceError>;
    readonly startLoop: () => Effect.Effect<never, DrainerPersistenceError>;
  }
>() {}

export const makeLedgerDrainerService = (
  redis: RedisClient,
  pgPool: Pool,
  config: DrainerConfig = DEFAULT_DRAINER_CONFIG
) => {
  /**
   * Initializes the Redis Consumer Group if it does not already exist
   */
  const initGroup = () =>
    Effect.tryPromise({
      try: async () => {
        try {
          await redis.xgroup("CREATE", config.streamKey, config.groupName, "0", "MKSTREAM");
        } catch (err: any) {
          // BUSYGROUP Consumer Group name already exists - safe to continue
          if (!err.message.includes("BUSYGROUP")) {
            throw err;
          }
        }
      },
      catch: (err) =>
        new DrainerPersistenceError({
          message: "Failed to initialize consumer group on Redis Stream",
          cause: err,
        }),
    });

  /**
   * Persists a batch of events into PostgreSQL within an atomic SQL transaction
   */
  const flushBatchToSql = async (
    events: ReadonlyArray<LedgerOutboxEvent>,
    pgClient: PoolClient
  ): Promise<void> => {
      try {
        await pgClient.query("BEGIN");

        for (const evt of events) {
          if (!isAccountingCurrency(evt.currency)) throw new Error("Unsupported journal currency");
          // 1. Invariant audit check prior to write
          let debitsSum = 0n;
          let creditsSum = 0n;
          for (const leg of evt.legs) {
            const amount = BigInt(leg.amountMinorUnits);
            if (leg.direction === "DEBIT") debitsSum += amount;
            if (leg.direction === "CREDIT") creditsSum += amount;
          }

          if (debitsSum !== creditsSum || debitsSum === 0n) {
            throw new Error(
              `Ledger invariant violated for intent ${evt.intentId}: debits=${debitsSum}, credits=${creditsSum}`
            );
          }

          // 2. Insert the canonical journal transaction.
          const journal = await pgClient.query(
            `INSERT INTO journal_transactions (id, intent_id, description, posted_at)
             VALUES ($1, $2, $3, TO_TIMESTAMP($4 / 1000.0))
             ON CONFLICT (id) DO NOTHING`,
            [evt.eventId, evt.intentId, "Redis outbox ledger settlement", evt.timestamp]
          );

          // An existing journal already contains its complete, immutable set of postings.
          if (journal.rowCount === 0) continue;
          for (const leg of evt.legs) {
            await pgClient.query(
              `INSERT INTO posting_lines (transaction_id, account_id, direction, amount)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (transaction_id, account_id, direction, amount) DO NOTHING`,
              [evt.eventId, accountInCurrency(leg.accountId, evt.currency), leg.direction, leg.amountMinorUnits]
            );
          }
        }

        await pgClient.query("COMMIT");
      } catch (err) {
        await pgClient.query("ROLLBACK");
        throw err;
      }
  };

  /**
   * Polls, processes, writes, and acknowledges a single stream batch
   */
  const readNewEntries = async () => (await redis.xreadgroup(
    "GROUP", config.groupName, config.consumerName, "COUNT", config.batchSize,
    "BLOCK", config.blockTimeoutMs, "STREAMS", config.streamKey, ">"
  )) as any;

  const reclaimPendingEntries = async () => {
    const result = (await redis.xautoclaim(
      config.streamKey, config.groupName, config.consumerName, config.claimIdleMs, "0-0", "COUNT", config.batchSize
    )) as any;
    return Array.isArray(result) ? result[1] ?? [] : [];
  };

  const drainBatch = () =>
    Effect.tryPromise({
      try: async () => {
        // Read batch from consumer group
        // Returns: [[streamKey, [[id, [field, val, ...]], ...]]]
        // First reclaim work abandoned by a crashed/stopped worker.
        // If none is available, consume new entries. This makes the group
        // safe across horizontally scaled API/worker processes.
        let entries = await reclaimPendingEntries();
        if (entries.length === 0) {
          const rawResults = await readNewEntries();
          if (!rawResults || rawResults.length === 0) return 0;
          entries = rawResults[0]?.[1] ?? [];
        }
        if (entries.length === 0) return 0;

        const messageIds: string[] = [];
        const eventsToPersist: LedgerOutboxEvent[] = [];
        const poisonMessageIds: string[] = [];

        for (const [id, fields] of entries) {
          let rawPayload: string | undefined;
          for (let i = 0; i < fields.length; i += 2) {
            if (fields[i] === "payload") rawPayload = fields[i + 1];
          }
          try {
            if (!rawPayload) throw new Error("missing payload field");
            const parsed = JSON.parse(rawPayload) as Partial<LedgerOutboxEvent>;
            if (typeof parsed.eventId !== "string" || parsed.eventId.length > 64 ||
                typeof parsed.intentId !== "string" || parsed.intentId.length > 64 ||
                typeof parsed.timestamp !== "number" || !Number.isFinite(parsed.timestamp) ||
                !isAccountingCurrency(parsed.currency) || !Array.isArray(parsed.legs) || parsed.legs.length < 2 ||
                !parsed.legs.every(leg => leg && typeof leg.accountId === "string" && leg.accountId.length <= 64 &&
                  (leg.direction === "DEBIT" || leg.direction === "CREDIT") &&
                  typeof leg.amountMinorUnits === "string" && /^[1-9]\d{0,19}$/.test(leg.amountMinorUnits))) {
              throw new Error("payload does not match LedgerOutboxEvent schema");
            }
            messageIds.push(id);
            eventsToPersist.push(parsed as LedgerOutboxEvent);
          } catch (err) {
            // Malformed messages are quarantined before ACK so a poison message cannot block the group forever.
            await redis.xadd(DEAD_LETTER_STREAM_KEY, "*", "sourceStream", config.streamKey, "sourceId", id,
              "error", String(err), "payload", rawPayload ?? "<missing>", "failedAt", new Date().toISOString());
            poisonMessageIds.push(id);
          }
        }

        if (eventsToPersist.length > 0) {
          const pgClient = await pgPool.connect();
          try {
            await flushBatchToSql(eventsToPersist, pgClient);
          } finally {
            pgClient.release();
          }

          // Acknowledge all processed entries
          await redis.xack(config.streamKey, config.groupName, ...messageIds);
        }
        if (poisonMessageIds.length > 0) {
          await redis.xack(config.streamKey, config.groupName, ...poisonMessageIds);
        }

        return messageIds.length + poisonMessageIds.length;
      },
      catch: (err) =>
        new DrainerPersistenceError({
          message: "Drainer batch execution failed",
          cause: err,
        }),
    });

  const startLoop = (): Effect.Effect<never, DrainerPersistenceError> =>
    Effect.forever(
      drainBatch().pipe(
        Effect.catchAll((err) =>
          Effect.logError(`Drainer cycle failure: ${err.message}`).pipe(
            Effect.zipRight(Effect.sleep("1000 millis")),
            Effect.as(0)
          )
        )
      )
    );

  return LedgerDrainerService.of({
    initGroup,
    drainBatch,
    startLoop,
  });
};
