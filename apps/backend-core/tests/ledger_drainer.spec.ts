import { describe, it, expect, vi } from "vitest";
import { Effect } from "effect";
import {
  makeOutboxStreamProducer,
  LedgerOutboxEvent,
  OUTBOX_STREAM_KEY,
} from "../src/persistence/outboxStream.js";
import {
  makeLedgerDrainerService,
  DEFAULT_DRAINER_CONFIG,
  DEAD_LETTER_STREAM_KEY,
} from "../src/persistence/ledgerDrainer.js";

describe("Redis Streams Outbox Drainer to PostgreSQL", () => {
  const sampleEvent: LedgerOutboxEvent = {
    eventId: "evt_journal_1001",
    intentId: "pi_stream_test_01",
    timestamp: Date.now(),
    currency: "USD",
    legs: [
      {
        accountId: "Assets:GatewayEscrow",
        accountType: "ASSET",
        direction: "DEBIT",
        amountMinorUnits: "5000",
      },
      {
        accountId: "Liabilities:MerchantPayable",
        accountType: "LIABILITY",
        direction: "CREDIT",
        amountMinorUnits: "4850",
      },
      {
        accountId: "Revenue:PlatformFees",
        accountType: "REVENUE",
        direction: "CREDIT",
        amountMinorUnits: "150",
      },
    ],
  };

  it("publishes journal posting event to Redis Stream via XADD", async () => {
    const mockRedis = {
      xadd: vi.fn().mockResolvedValue("1726581234567-0"),
    } as any;

    const producer = makeOutboxStreamProducer(mockRedis);
    const streamEntryId = await Effect.runPromise(producer.publishJournalPosting(sampleEvent));

    expect(streamEntryId).toBe("1726581234567-0");
    expect(mockRedis.xadd).toHaveBeenCalledWith(
      OUTBOX_STREAM_KEY,
      "*",
      "eventId",
      sampleEvent.eventId,
      "intentId",
      sampleEvent.intentId,
      "timestamp",
      sampleEvent.timestamp.toString(),
      "payload",
      JSON.stringify(sampleEvent)
    );
  });

  it("drains stream batch, commits atomic SQL transaction, and acknowledges with XACK", async () => {
    const mockRedis = {
      xreadgroup: vi.fn().mockResolvedValue([
        [
          OUTBOX_STREAM_KEY,
          [
            [
              "1726581234567-0",
              ["eventId", sampleEvent.eventId, "payload", JSON.stringify(sampleEvent)],
            ],
          ],
        ],
      ]),
      xack: vi.fn().mockResolvedValue(1),
      xautoclaim: vi.fn().mockResolvedValue(["0-0", [], []]),
    } as any;

    const queryMock = vi.fn().mockResolvedValue({ rowCount: 1 });
    const mockPgClient = {
      query: queryMock,
      release: vi.fn(),
    };
    const mockPgPool = {
      connect: vi.fn().mockResolvedValue(mockPgClient),
    } as any;

    const drainer = makeLedgerDrainerService(mockRedis, mockPgPool, {
      ...DEFAULT_DRAINER_CONFIG,
      consumerName: "test_consumer",
    });

    const processedCount = await Effect.runPromise(drainer.drainBatch());

    expect(processedCount).toBe(1);
    // Verify SQL transaction lifecycle: BEGIN -> Journal Insert -> 3 Legs -> COMMIT
    expect(queryMock).toHaveBeenNthCalledWith(1, "BEGIN");
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO journal_transactions"),
      expect.arrayContaining([sampleEvent.eventId, sampleEvent.intentId, "Redis outbox ledger settlement"])
    );
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO posting_lines"),
      expect.arrayContaining([sampleEvent.eventId, "Assets:GatewayEscrow", "DEBIT", "5000"])
    );
    expect(queryMock).toHaveBeenLastCalledWith("COMMIT");
    expect(mockPgClient.release).toHaveBeenCalled();

    // Verify Redis stream message ACK
    expect(mockRedis.xack).toHaveBeenCalledWith(
      OUTBOX_STREAM_KEY,
      DEFAULT_DRAINER_CONFIG.groupName,
      "1726581234567-0"
    );
  });

  it("rolls back SQL transaction and halts XACK if double-entry balance is violated", async () => {
    const unbalancedEvent: LedgerOutboxEvent = {
      ...sampleEvent,
      eventId: "evt_broken_balance",
      legs: [
        {
          accountId: "Assets:GatewayEscrow",
          accountType: "ASSET",
          direction: "DEBIT",
          amountMinorUnits: "5000",
        },
        {
          accountId: "Liabilities:MerchantPayable",
          accountType: "LIABILITY",
          direction: "CREDIT",
          amountMinorUnits: "4000", // Leaves 1000 minor unit gap
        },
      ],
    };

    const mockRedis = {
      xreadgroup: vi.fn().mockResolvedValue([
        [
          OUTBOX_STREAM_KEY,
          [
            [
              "1726589999999-0",
              ["eventId", unbalancedEvent.eventId, "payload", JSON.stringify(unbalancedEvent)],
            ],
          ],
        ],
      ]),
      xack: vi.fn(),
      xautoclaim: vi.fn().mockResolvedValue(["0-0", [["1726589999999-0", ["eventId", unbalancedEvent.eventId, "payload", JSON.stringify(unbalancedEvent)]]], []]),
    } as any;

    const queryMock = vi.fn().mockResolvedValue({});
    const mockPgClient = {
      query: queryMock,
      release: vi.fn(),
    };
    const mockPgPool = {
      connect: vi.fn().mockResolvedValue(mockPgClient),
    } as any;

    const drainer = makeLedgerDrainerService(mockRedis, mockPgPool);
    const exit = await Effect.runPromiseExit(drainer.drainBatch());

    expect(exit._tag).toBe("Failure");
    expect(queryMock).toHaveBeenCalledWith("ROLLBACK");
    // Ensure corrupted messages are NEVER acknowledged
    expect(mockRedis.xack).not.toHaveBeenCalled();
    expect(mockPgClient.release).toHaveBeenCalled();
  });

  it("reclaims abandoned pending messages from another worker", async () => {
    const mockRedis = {
      xautoclaim: vi.fn().mockResolvedValue([
        "0-0",
        [["1726590000000-0", ["eventId", sampleEvent.eventId, "payload", JSON.stringify(sampleEvent)]]],
        [],
      ]),
      xack: vi.fn().mockResolvedValue(1),
      xreadgroup: vi.fn(),
    } as any;
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 1 });
    const mockPgClient = { query: queryMock, release: vi.fn() };
    const mockPgPool = { connect: vi.fn().mockResolvedValue(mockPgClient) } as any;
    const drainer = makeLedgerDrainerService(mockRedis, mockPgPool, {
      ...DEFAULT_DRAINER_CONFIG, consumerName: "worker_b", claimIdleMs: 1000,
    });

    const processed = await Effect.runPromise(drainer.drainBatch());
    expect(processed).toBe(1);
    expect(mockRedis.xautoclaim).toHaveBeenCalledWith(
      OUTBOX_STREAM_KEY, DEFAULT_DRAINER_CONFIG.groupName, "worker_b", 1000, "0-0", "COUNT", DEFAULT_DRAINER_CONFIG.batchSize
    );
    expect(mockRedis.xreadgroup).not.toHaveBeenCalled();
    expect(mockRedis.xack).toHaveBeenCalledWith(OUTBOX_STREAM_KEY, DEFAULT_DRAINER_CONFIG.groupName, "1726590000000-0");
  });

  it("uses new messages when no abandoned work is available", async () => {
    const mockRedis = {
      xautoclaim: vi.fn().mockResolvedValue(["0-0", [], []]),
      xreadgroup: vi.fn().mockResolvedValue([[OUTBOX_STREAM_KEY, [["1726590000001-0", ["eventId", sampleEvent.eventId, "payload", JSON.stringify(sampleEvent)]]]]]),
      xack: vi.fn().mockResolvedValue(1),
    } as any;
    const queryMock = vi.fn().mockResolvedValue({ rowCount: 1 });
    const mockPgClient = { query: queryMock, release: vi.fn() };
    const mockPgPool = { connect: vi.fn().mockResolvedValue(mockPgClient) } as any;
    const drainer = makeLedgerDrainerService(mockRedis, mockPgPool);
    const processed = await Effect.runPromise(drainer.drainBatch());
    expect(processed).toBe(1);
    expect(mockRedis.xreadgroup).toHaveBeenCalled();
  });


  it("quarantines malformed payloads in the dead-letter stream before acknowledging them", async () => {
    const mockRedis = {
      xautoclaim: vi.fn().mockResolvedValue(["0-0", [], []]),
      xreadgroup: vi.fn().mockResolvedValue([[OUTBOX_STREAM_KEY, [["1726590000002-0", ["payload", "{bad-json"]]]]]),
      xadd: vi.fn().mockResolvedValue("1726590000003-0"),
      xack: vi.fn().mockResolvedValue(1),
    } as any;
    const mockPgPool = { connect: vi.fn() } as any;
    const drainer = makeLedgerDrainerService(mockRedis, mockPgPool);
    const processed = await Effect.runPromise(drainer.drainBatch());
    expect(processed).toBe(1);
    expect(mockRedis.xadd).toHaveBeenCalledWith(
      DEAD_LETTER_STREAM_KEY, "*", "sourceStream", OUTBOX_STREAM_KEY, "sourceId", "1726590000002-0",
      "error", expect.any(String), "payload", "{bad-json", "failedAt", expect.any(String)
    );
    expect(mockRedis.xack).toHaveBeenCalledWith(OUTBOX_STREAM_KEY, DEFAULT_DRAINER_CONFIG.groupName, "1726590000002-0");
    expect(mockPgPool.connect).not.toHaveBeenCalled();
  });

});