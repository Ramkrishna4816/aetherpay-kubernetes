import { describe, it, expect, beforeEach } from "vitest";
import { Effect } from "effect";
import { withIdempotency } from "../src/engine/idempotency.js";

// Lightweight mock for Redis operations in test harness
const createMockRedis = () => {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, val: string, _opt?: string, _ttl?: number, flag?: string) => {
      if (flag === "NX" && store.has(key)) return null;
      store.set(key, val);
      return "OK";
    },
    del: async (key: string) => store.delete(key),
  } as any;
};

describe("Day 3: Idempotency & Distributed Deduplication", () => {
  let mockRedis: any;

  beforeEach(() => {
    mockRedis = createMockRedis();
  });

  it("executes action once and caches result for subsequent duplicate calls", async () => {
    let executionCount = 0;
    const paymentAction = Effect.sync(() => {
      executionCount++;
      return { chargeId: "ch_test_12345", status: "succeeded" };
    });

    const runCall = withIdempotency(mockRedis, "idem_key_abc", 60, paymentAction);

    // First call executes underlying effect
    const res1 = await Effect.runPromise(runCall);
    expect(res1.chargeId).toBe("ch_test_12345");
    expect(executionCount).toBe(1);

    // Duplicate call returns cached response without incrementing execution count
    const res2 = await Effect.runPromise(runCall);
    expect(res2.chargeId).toBe("ch_test_12345");
    expect(executionCount).toBe(1);
  });

  it("blocks concurrent in-flight requests with identical idempotency key", async () => {
    // Inject in-flight state
    await mockRedis.set("idempotency:idem_inflight", JSON.stringify({ status: "IN_FLIGHT" }));

    const dummyAction = Effect.succeed("processed");
    const program = withIdempotency(mockRedis, "idem_inflight", 60, dummyAction);

    const exit = await Effect.runPromiseExit(program);
    expect(exit._tag).toBe("Failure");
  });
});
describe("idempotency safety invariants", () => {
  let mockRedis: any;

  beforeEach(() => {
    mockRedis = createMockRedis();
  });

  it("rejects reuse of a key for a different request fingerprint", async () => {
    const action = Effect.succeed({ chargeId: "ch_1" });
    await Effect.runPromise(withIdempotency(mockRedis, "idem_fingerprint", 60, action, "request-a"));

    const exit = await Effect.runPromiseExit(
      withIdempotency(mockRedis, "idem_fingerprint", 60, Effect.succeed({ chargeId: "ch_2" }), "request-b")
    );

    expect(exit._tag).toBe("Failure");
  });

  it("removes an in-flight key when the underlying action fails", async () => {
    const exit = await Effect.runPromiseExit(
      withIdempotency(mockRedis, "idem_failure", 60, Effect.fail("boom"), "request-a")
    );

    expect(exit._tag).toBe("Failure");
    expect(await mockRedis.get("idempotency:idem_failure")).toBeNull();
  });
});
