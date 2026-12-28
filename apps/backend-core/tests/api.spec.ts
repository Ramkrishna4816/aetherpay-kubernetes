import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { RequiresPaymentMethod } from "../src/domain/paymentIntent.js";

let storedIntent: any = null;
const redisStore = new Map<string, string>();
const testOperations = new Map<string, { fingerprint: string; result: unknown }>();

vi.mock("../src/infra/clients.js", () => ({
  pgPool: {},
  redisClient: {
    ping: vi.fn().mockResolvedValue("PONG"),
    set: vi.fn(async (key: string, value: string, ...args: any[]) => {
      if (args.includes("NX") && redisStore.has(key)) return null;
      redisStore.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    del: vi.fn(async (key: string) => (redisStore.delete(key) ? 1 : 0)),
    eval: vi.fn(async (script: string, _numKeys: number, key: string, token: string) => {
      // Emulate both atomic lock release and the fixed-window rate limiter.
      // The production limiter script uses INCR/PEXPIRE/PTTL; the prior mock
      // treated every Lua script as a lock release and returned 0, causing 503s.
      if (script.includes("redis.call('INCR'")) {
        const current = Number(redisStore.get(key) ?? "0") + 1;
        redisStore.set(key, String(current));
        return [current, 60_000];
      }
      const current = redisStore.get(key);
      if (current === token) {
        redisStore.delete(key);
        return 1;
      }
      return 0;
    }),
    on: vi.fn(),
  },
  db: {
    selectFrom: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    execute: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("../src/api/auth.js", async (importActual) => ({
  ...(await importActual<typeof import("../src/api/auth.js")>()),
  makeAuthService: () => ({
    authenticate: async (token: string) => {
      if (token === "test_dashboard_session") return { kind: "session", merchantId: "test-merchant", role: "system_admin", username: "test", expiresAt: new Date() };
      if (token === "test_read_key") return { kind: "api_key", merchantId: "test-merchant", scope: "payments:read" };
      if (token === "test_merchant_session") return { kind: "session", merchantId: "other-merchant", role: "merchant_admin", username: "other", expiresAt: new Date() };
      return null;
    },
  }),
}));

vi.mock("../src/engine/sqlPaymentOperation.js", () => ({
  runSqlPaymentOperation: async (db: unknown, input: { merchantId: string; kind: string; key: string; intentId?: string; fingerprint: string },
    execute: (context: unknown) => Promise<unknown>) => {
    if (input.intentId && input.intentId !== storedIntent?.intentId) throw { _tag: "IntentNotFoundError" };
    const key = JSON.stringify([input.merchantId, input.kind, input.key]);
    const fingerprint = JSON.stringify([input.intentId, input.fingerprint]);
    const cached = testOperations.get(key);
    if (cached && cached.fingerprint !== fingerprint) throw { _tag: "IdempotencyConflictError" };
    if (cached) return cached.result;
    const result = await execute({ db, operationId: randomUUID(), committedState: null, gatewayEffect: (perform: () => unknown) => perform() });
    testOperations.set(key, { fingerprint, result });
    return result;
  },
}));

vi.mock("../src/api/operations.js", async (importActual) => ({
  ...(await importActual<typeof import("../src/api/operations.js")>()),
  recordGatewayExecution: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../src/ledger/repository.js", () => ({
  makeSqlLedgerRepository: () => ({
    persistTransaction: () => Effect.succeed(undefined),
    getAccountBalance: () => Effect.succeed({ debits: 0n, credits: 0n, netBalance: 0n }),
  }),
  LedgerRepository: {},
}));

vi.mock("../src/engine/paymentIntentRepository.js", async () => {
  const actual = await vi.importActual<any>("../src/engine/paymentIntentRepository.js");
  return {
    ...actual,
    makeSqlPaymentIntentRepository: () => ({
      create: (intent: any) => Effect.sync(() => { storedIntent = intent; }),
      get: () => Effect.succeed(storedIntent),
      set: (_id: string, state: any) => Effect.sync(() => { storedIntent = state; }),
    }),
  };
});

import { createServer } from "../src/api/server.js";

const app = createServer();

describe("Health endpoints", () => {
  it("stays alive but not ready while Redis is unavailable", async () => {
    const { redisClient } = await import("../src/infra/clients.js");
    vi.mocked(redisClient.ping).mockRejectedValue(new Error("offline"));
    try {
      expect((await request(app).get("/ready")).status).toBe(503);
      expect((await request(app).get("/live")).status).toBe(200);
    } finally {
      vi.mocked(redisClient.ping).mockResolvedValue("PONG");
    }
    expect((await request(app).get("/ready")).status).toBe(200);
  });
});
const authenticated = () => {
  const agent = request(app);
  return {
    post: (path: string) => {
      const call = agent.post(path).set("Authorization", "Bearer test_dashboard_session");
      return path === "/api/v1/payment-intents" ? call.set("Idempotency-Key", randomUUID()) : call;
    },
  };
};

describe("HTTP API Layer", () => {
  beforeEach(() => {
    storedIntent = null;
    redisStore.clear();
    testOperations.clear();
  });

  it("returns 200 OK on the /health endpoint", async () => {
    const response = await request(app).get("/health");
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("ok");
  });

  it("creates durable payment intents", async () => {
    const response = await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    expect(response.status).toBe(201);
    expect(response.body.status).toBe("RequiresPaymentMethod");
    expect(response.body.amount).toBe("5000");
  });

  it("requires an idempotency key for payment confirmation", async () => {
    const response = await authenticated()
      .post("/api/v1/payments/pi_test_123/confirm")
      .send({ token: "tok_visa_valid" });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe("invalid_request_error");
  });

  it("bridges Express to the canonical payment engine and returns 200 on success", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const response = await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_test_123")
      .send({ token: "tok_visa_valid" });

    expect(response.status).toBe(200);
    expect(response.body.status).toBe("AUTHORIZED");
    expect(response.body.id).toBe(storedIntent.intentId);
  });

  it("returns the cached result for an identical idempotent retry", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const first = await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_retry_123")
      .send({ token: "tok_visa_valid" });

    const second = await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_retry_123")
      .send({ token: "tok_visa_valid" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });

  it("captures an authorized payment and commits the ledger", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const confirm = await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_capture_123")
      .send({ token: "tok_visa_valid" });

    expect(confirm.status).toBe(200);
    expect(confirm.body.status).toBe("AUTHORIZED");

    const capture = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/capture`)
      .set("Idempotency-Key", "capture_test_123")
      .send({});

    expect(capture.status).toBe(200);
    expect(capture.body.status).toBe("CAPTURED");
    expect(capture.body.ledgerStatus).toBe("COMMITTED");
  });

  it("rejects capture before authorization", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const capture = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/capture`)
      .set("Idempotency-Key", "capture_before_auth_123")
      .send({});

    expect(capture.status).toBe(409);
    expect(capture.body.error).toBe("invalid_state_transition");
  });

  it("cancels an authorized payment", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const confirm = await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_cancel_123")
      .send({ token: "tok_visa_valid" });

    expect(confirm.status).toBe(200);
    expect(confirm.body.status).toBe("AUTHORIZED");

    const cancel = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/cancel`)
      .set("Idempotency-Key", "cancel_test_123")
      .send({});

    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe("CANCELLED");
  });

  it("rejects cancellation before authorization", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const cancel = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/cancel`)
      .set("Idempotency-Key", "cancel_before_auth_123")
      .send({});

    expect(cancel.status).toBe(409);
    expect(cancel.body.error).toBe("invalid_state_transition");
  });

  it("rejects cancellation after capture", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const confirm = await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_cancel_after_capture_123")
      .send({ token: "tok_visa_valid" });
    expect(confirm.status).toBe(200);

    const capture = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/capture`)
      .set("Idempotency-Key", "capture_cancel_after_123")
      .send({});
    expect(capture.status).toBe(200);

    const cancel = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/cancel`)
      .set("Idempotency-Key", "cancel_after_capture_123")
      .send({});

    expect(cancel.status).toBe(409);
    expect(cancel.body.error).toBe("invalid_state_transition");
  });

  it("returns the cached cancellation result for an identical idempotent retry", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    const confirm = await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_cancel_retry_123")
      .send({ token: "tok_visa_valid" });
    expect(confirm.status).toBe(200);

    const first = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/cancel`)
      .set("Idempotency-Key", "cancel_retry_123")
      .send({});
    const second = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/cancel`)
      .set("Idempotency-Key", "cancel_retry_123")
      .send({});

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });


  it("partially refunds a captured payment", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_refund_partial_123")
      .send({ token: "tok_visa_valid" });

    const capture = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/capture`)
      .set("Idempotency-Key", "capture_refund_partial_123")
      .send({});
    expect(capture.status).toBe(200);

    const refund = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/refunds`)
      .set("Idempotency-Key", "refund_partial_123")
      .send({ amount: "2000" });

    expect(refund.status).toBe(200);
    expect(refund.body.status).toBe("PARTIALLY_REFUNDED");
    expect(refund.body.refundAmount).toBe("2000");
    expect(refund.body.refundedAmount).toBe("2000");
    expect(refund.body.remainingRefundableAmount).toBe("3000");
    expect(refund.body.ledgerStatus).toBe("COMMITTED");
  });

  it("supports multiple partial refunds until the payment is fully refunded", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_refund_full_123")
      .send({ token: "tok_visa_valid" });
    await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/capture`)
      .set("Idempotency-Key", "capture_refund_full_123")
      .send({});

    const first = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/refunds`)
      .set("Idempotency-Key", "refund_first_123")
      .send({ amount: "2000" });
    const second = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/refunds`)
      .set("Idempotency-Key", "refund_second_123")
      .send({ amount: "3000" });

    expect(first.status).toBe(200);
    expect(first.body.status).toBe("PARTIALLY_REFUNDED");
    expect(second.status).toBe(200);
    expect(second.body.status).toBe("REFUNDED");
    expect(second.body.refundedAmount).toBe("5000");
    expect(second.body.remainingRefundableAmount).toBe("0");
  });

  it("rejects an over-refund", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_refund_limit_123")
      .send({ token: "tok_visa_valid" });
    await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/capture`)
      .set("Idempotency-Key", "capture_refund_limit_123")
      .send({});

    const refund = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/refunds`)
      .set("Idempotency-Key", "refund_limit_123")
      .send({ amount: "5001" });

    expect(refund.status).toBe(409);
    expect(refund.body.error).toBe("refund_limit_exceeded");
    expect(refund.body.available).toBe("5000");
  });

  it("returns the cached result for an identical refund retry", async () => {
    await authenticated()
      .post("/api/v1/payment-intents")
      .send({ amount: "5000", currency: "USD" });

    await authenticated()
      .post(`/api/v1/payments/${storedIntent.intentId}/confirm`)
      .set("Idempotency-Key", "confirm_refund_retry_123")
      .send({ token: "tok_visa_valid" });
    await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/capture`)
      .set("Idempotency-Key", "capture_refund_retry_123")
      .send({});

    const first = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/refunds`)
      .set("Idempotency-Key", "refund_retry_123")
      .send({ amount: "1000" });
    const second = await authenticated()
      .post(`/api/v1/payment-intents/${storedIntent.intentId}/refunds`)
      .set("Idempotency-Key", "refund_retry_123")
      .send({ amount: "1000" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });

});

describe("HTTP regression coverage", () => {
  beforeEach(() => { storedIntent = null; redisStore.clear(); testOperations.clear(); });
  it("returns a typed 404 for an unknown confirmation", async () => {
    const res = await authenticated().post("/api/v1/payments/pi_missing/confirm").set("Idempotency-Key", "unknown_confirm").send({ token: "tok_visa_valid" });
    expect(res.status).toBe(404);
  });
  it("returns 409 when an idempotency key is reused with different input", async () => {
    await authenticated().post("/api/v1/payment-intents").send({ amount: "100", currency: "USD" });
    const path = `/api/v1/payments/${storedIntent.intentId}/confirm`;
    await authenticated().post(path).set("Idempotency-Key", "changed_input").send({ token: "tok_visa_valid" });
    const res = await authenticated().post(path).set("Idempotency-Key", "changed_input").send({ token: "tok_declined" });
    expect(res.status).toBe(409);
  });
  it("rejects boolean amounts before persistence", async () => {
    const res = await authenticated().post("/api/v1/payment-intents").send({ amount: true, currency: "USD" });
    expect(res.status).toBe(400); expect(storedIntent).toBeNull();
  });
  it("returns JSON for malformed JSON input", async () => {
    const res = await authenticated().post("/api/v1/payment-intents").set("Content-Type", "application/json").send('{"amount":');
    expect(res.status).toBe(400); expect(res.body.error).toBe("invalid_json");
  });
  it("rejects invalid chaos ranges and prototype keys", async () => {
    expect((await authenticated().post("/api/v1/chaos/update").send({ acquirer: "STRIPE", config: { failureRate: 2 } })).status).toBe(400);
    expect((await authenticated().post("/api/v1/chaos/update").send({ acquirer: "__proto__", config: {} })).status).toBe(400);
  });
  it("requires authenticated requests for payments and administration", async () => {
    for (const path of ["/api/v1/payment-intents/pi_test", "/api/operations/overview", "/api/v1/chaos/status", "/metrics"]) {
      expect((await request(app).get(path)).status).toBe(401);
    }
    expect((await request(app).get("/api/auth/session").set("Cookie", "session=test_dashboard_session")).status).toBe(401);
  });
  it("rejects unauthorised origins, write attempts by read-only keys and chaos access by merchants", async () => {
    const denied = await request(app).get("/api/v1/chaos/status").set("Authorization", "Bearer test_dashboard_session").set("Origin", "https://other.example");
    expect(denied.status).toBe(403);
    expect(denied.header["access-control-allow-origin"]).toBeUndefined();
    const write = await request(app).post("/api/v1/payment-intents").set("Authorization", "Bearer test_read_key").send({ amount: "100", currency: "USD" });
    expect(write.status).toBe(403);
    expect(storedIntent).toBeNull();
    const chaos = await request(app).get("/api/v1/chaos/status").set("Authorization", "Bearer test_merchant_session");
    expect(chaos.status).toBe(403);
  });
});
