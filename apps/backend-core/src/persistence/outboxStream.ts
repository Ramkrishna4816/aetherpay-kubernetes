import { Context, Effect, Data } from "effect";
import type { RedisClient } from "../redisClient.js";

export interface OutboxPostingLeg {
  readonly accountId: string;
  readonly accountType: "ASSET" | "LIABILITY" | "REVENUE";
  readonly direction: "DEBIT" | "CREDIT";
  readonly amountMinorUnits: string;
}

export interface LedgerOutboxEvent {
  readonly eventId: string;
  readonly intentId: string;
  readonly timestamp: number;
  readonly currency: string;
  readonly legs: ReadonlyArray<OutboxPostingLeg>;
}

export class StreamPublishError extends Data.TaggedError("StreamPublishError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

export class OutboxStreamProducer extends Context.Tag("OutboxStreamProducer")<
  OutboxStreamProducer,
  {
    readonly publishJournalPosting: (
      event: LedgerOutboxEvent
    ) => Effect.Effect<string, StreamPublishError>;
  }
>() {}

export const OUTBOX_STREAM_KEY = "stream:ledger_outbox";
export const DRAINER_CONSUMER_GROUP = "group:ledger_sql_drainers";

export const makeOutboxStreamProducer = (redisClient: RedisClient) =>
  OutboxStreamProducer.of({
    publishJournalPosting: (event) =>
      Effect.tryPromise({
        try: async () => {
          // XADD stream:ledger_outbox * eventId <id> intentId <intentId> payload <json>
          const entryId = await redisClient.xadd(
            OUTBOX_STREAM_KEY,
            "*",
            "eventId",
            event.eventId,
            "intentId",
            event.intentId,
            "timestamp",
            event.timestamp.toString(),
            "payload",
            JSON.stringify(event)
          );
          return entryId as string;
        },
        catch: (err) =>
          new StreamPublishError({
            cause: err,
            message: `Failed to append event ${event.eventId} to Redis Stream`,
          }),
      }),
  });