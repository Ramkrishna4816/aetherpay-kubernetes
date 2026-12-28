import { randomUUID } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { WebhookService } from "../src/webhook/lifecycle.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const intents = "/api/v1/payment-intents";

/** Full HTTP application on real PostgreSQL and Redis. */
describe.skipIf(!databaseUrl)("Public demo sandboxes over HTTP", () => {
  const schema = `test_demo_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: databaseUrl });
  let pool: pg.Pool;
  let server: Server;
  let webhooks: WebhookService;
  let closeClients: () => Promise<void>;
  let closeExpired: () => Promise<void>;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(databaseUrl!);
    url.searchParams.set("options", `-c search_path=${schema}`);
    vi.stubEnv("DATABASE_URL", url.href);
    const [clients, { initDatabase }, { createServer }, { loadRuntimeConfig }, lifecycle, sandbox] = await Promise.all([
      import("../src/infra/clients.js"), import("../src/infra/initDb.js"), import("../src/api/server.js"),
      import("../src/infra/runtimeConfig.js"), import("../src/webhook/lifecycle.js"), import("../src/demo/sandbox.js"),
    ]);
    pool = clients.pgPool;
    await initDatabase(pool);
    server = createHttpServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const config = loadRuntimeConfig({
      DEMO_MODE: "true", DEMO_DAILY_LIMIT: "10", WEBHOOK_ENCRYPTION_KEY: "5a".repeat(32), TRUST_PROXY_HOPS: "1", ENABLE_CHAOS_ADMIN: "false",
      DEMO_RECEIVER_ORIGIN: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    });
    server.on("request", createServer(config));
    webhooks = lifecycle.createWebhookService(pool, config.webhookOptions);
    closeExpired = () => sandbox.closeExpiredSandboxes(pool);
    closeClients = async () => { await pool.end(); clients.redisClient.disconnect(); clients.drainerRedisClient.disconnect(); };
  }, 60_000);

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise(resolve => server ? server.close(resolve) : resolve(undefined));
    await closeClients?.();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    vi.unstubAllEnvs();
  });

  // Separate client addresses keep the shared per-IP limiter out of these assertions.
  const visit = async () => {
    const ip = `198.51.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
    const opened = await request(server).post("/api/demo/session").set("X-Forwarded-For", ip).send({});
    const send = (method: "get" | "post" | "delete", path: string, body?: object, key: string = randomUUID()) => {
      const call = request(server)[method](path).set("X-Forwarded-For", ip).set("Authorization", `Bearer ${opened.body.token}`).set("Idempotency-Key", key);
      return body ? call.send(body) : call;
    };
    return { opened, get: (path: string) => send("get", path), post: (path: string, body: object = {}, key?: string) => send("post", path, body, key) };
  };
  type Visitor = Awaited<ReturnType<typeof visit>>;
  const pay = async (visitor: Visitor, token = "tok_visa_valid", key?: string) => {
    const created = await visitor.post(intents, { amount: "1000", currency: "USD" });
    expect(created.status).toBe(201);
    return { id: created.body.id as string, result: await visitor.post(`/api/v1/payments/${created.body.id}/confirm`, { token }, key) };
  };

  it("seeds balanced, reconciled history and isolates visitors from each other and from administration", async () => {
    const [a, b] = [await visit(), await visit()];
    expect(a.opened.status).toBe(201);
    expect(a.opened.body).toMatchObject({ role: "demo" });
    expect(a.opened.body.merchantId).not.toBe(b.opened.body.merchantId);

    const integrity = await a.get("/api/v1/reconciliation/ledger-integrity");
    expect(integrity.body).toMatchObject({ status: "healthy", issueCount: 0 });
    expect(integrity.body.transactionCount).toBeGreaterThan(15);
    const { balances } = (await a.get("/api/ledger/balances")).body as { balances: { currency: string; accountType: string; balance: string }[] };
    for (const currency of ["USD", "EUR", "GBP", "INR"]) {
      const sum = (types: string[]) => balances.filter(row => row.currency === currency && types.includes(row.accountType)).reduce((total, row) => total + BigInt(row.balance), 0n);
      expect(sum(["ASSET"])).toBe(sum(["LIABILITY", "REVENUE"]));
      expect(sum(["ASSET"])).toBeGreaterThan(0n);
    }
    const runs = (await a.get("/api/reconciliation/runs")).body.runs;
    expect(runs.map((run: { currency: string; discrepancyCount: number }) => [run.currency, run.discrepancyCount])).toEqual([["USD", 4], ["EUR", 0]]);
    const analytics = (await a.get("/api/operations/analytics?days=14&currency=USD")).body;
    expect(analytics.daily).toHaveLength(14);
    expect(analytics.daily.reduce((total: number, row: { created: number }) => total + row.created, 0)).toBe(25);
    expect(analytics.gateways.map((row: { gateway: string }) => row.gateway).sort()).toEqual(["ADYEN", "STRIPE"]);

    const mine = (await a.get("/api/payment-intents?status=Captured")).body.payments[0].id;
    expect((await a.get(`/api/payment-intents/${mine}/timeline`)).body.entries.map((entry: { category: string }) => entry.category))
      .toEqual(expect.arrayContaining(["event", "gateway", "journal"]));
    for (const path of [`${intents}/${mine}`, `/api/payment-intents/${mine}/timeline`, `/api/reconciliation/runs/${runs[0].runId}`]) {
      expect((await b.get(path)).status).toBe(404);
    }
    expect((await b.post(`${intents}/${mine}/refunds`)).status).toBe(404);
    expect((await a.get("/metrics")).status).toBe(403);
    const health = (await a.get("/api/health/details")).body;
    expect(health.metrics).toBeNull();
    expect(health.worker).not.toHaveProperty("delivered");
    for (const url of ["https://example.com/hook", "http://169.254.169.254/latest", "demo-receiver:other"]) {
      expect((await a.post("/api/webhooks/endpoints", { url })).status).toBe(403);
    }
    expect((await request(server).post("/api/auth/login").set("X-Forwarded-For", "198.51.100.9")
      .send({ username: a.opened.body.username, password: "disabled" })).status).toBe(401);
  }, 30_000);

  it("contains chaos and circuit breakers to one sandbox and fails over to the next gateway", async () => {
    const [a, b] = [await visit(), await visit()];
    expect((await a.post("/api/v1/chaos/update", { acquirer: "STRIPE", config: { failureRate: 1 } })).body.chaosState.STRIPE.failureRate).toBe(1);
    expect((await b.get("/api/v1/chaos/status")).body.STRIPE.failureRate).toBe(0);
    for (let index = 0; index < 3; index += 1) {
      const { result } = await pay(a);
      expect(result.body).toMatchObject({ status: "AUTHORIZED", settledByAcquirer: "ADYEN", failoverAttempts: 2 });
    }
    const circuit = async (visitor: Visitor) => (await visitor.get("/api/gateways")).body.gateways.find((gateway: { id: string }) => gateway.id === "STRIPE");
    expect(await circuit(a)).toMatchObject({ circuitState: "Open", reason: expect.stringContaining("3/3") });
    expect(await circuit(b)).toMatchObject({ circuitState: "Closed", consecutiveFailures: 0 });
    // An open circuit skips the failing gateway, so no STRIPE span is recorded.
    expect((await pay(a)).result.body.trace.map((span: { name: string }) => span.name)).toEqual(["Acquirer Auth: ADYEN"]);
    expect((await pay(b)).result.body.settledByAcquirer).toBe("STRIPE");
    expect((await a.post("/api/gateways/STRIPE/reset")).status).toBe(200);
    expect((await circuit(a)).circuitState).toBe("Closed");
  }, 30_000);

  it("recovers an unresolved operation after the original idempotency key is lost", async () => {
    const [a, b] = [await visit(), await visit()];
    const { id, result } = await pay(a, "tok_unknown");
    expect(result.status).toBe(503);
    expect((await a.post(`/api/v1/payments/${id}/confirm`, { token: "tok_unknown" })).status).toBe(409);
    expect((await a.get(`/api/payment-intents/${id}/timeline`)).body.pendingOperation).toMatchObject({ kind: "confirm", status: "UNKNOWN", recoverable: true });
    expect((await b.post(`${intents}/${id}/recover`)).status).toBe(409);
    const recovered = await a.post(`${intents}/${id}/recover`);
    expect(recovered.body.status).toBe("AUTHORIZED");
    expect((await a.post(`${intents}/${id}/recover`)).body.code).toBe("no_pending_operation");
    // Recovery reuses the persisted gateway reply instead of dispatching again.
    const stored = await pool.query("SELECT gateway_result FROM payment_operations WHERE intent_id=$1 AND kind='confirm'", [id]);
    expect(JSON.parse(stored.rows[0].gateway_result).response.gatewayTxId).toBe(recovered.body.gatewayTransactionId);
    expect((await a.post(`${intents}/${id}/capture`)).body.status).toBe("CAPTURED");
  }, 30_000);

  it("delivers signed webhooks to the built-in receiver, then retries and replays them", async () => {
    const a = await visit();
    while (await webhooks.publishBatch()) { /* drain the outbox */ }
    while (await webhooks.deliverNext()) { /* attempt every due delivery */ }
    const list = async (status: string) => (await a.get(`/api/webhooks/deliveries?status=${status}&limit=100`)).body as { total: number; deliveries: { id: string; endpointUrl: string }[] };
    const [delivered, pending, dead] = [await list("delivered"), await list("pending"), await list("dead_letter")];
    expect(delivered.total).toBe(6);
    expect(new Set(pending.deliveries.map(item => item.endpointUrl))).toEqual(new Set(["demo-receiver:recovering"]));
    expect(new Set(dead.deliveries.map(item => item.endpointUrl))).toEqual(new Set(["demo-receiver:rejecting"]));

    const root = "/api/webhooks/deliveries/";
    expect((await a.post(root + dead.deliveries[0]!.id + "/retry")).status).toBe(409);
    expect((await a.post(root + pending.deliveries[0]!.id + "/retry")).status).toBe(202);
    expect((await a.post(root + dead.deliveries[0]!.id + "/replay")).status).toBe(202);
    expect((await a.post(root + delivered.deliveries[0]!.id + "/replay")).status).toBe(202);
    while (await webhooks.deliverNext()) { /* attempt the three queued deliveries */ }
    for (const [item, outcomes] of [
      [pending.deliveries[0]!, ["DELIVERED", "HTTP_RETRYABLE"]], [dead.deliveries[0]!, ["DELIVERED", "HTTP_REJECTED"]],
      [delivered.deliveries[0]!, ["DELIVERED", "DELIVERED"]],
    ] as const) {
      const detail = (await a.get(root + item.id)).body;
      expect(detail.status).toBe("delivered");
      expect(detail.history.map((attempt: { outcome: string }) => attempt.outcome)).toEqual(outcomes);
    }
    const { rows: [row] } = await pool.query("SELECT endpoint_id,event_id FROM webhook_deliveries WHERE id=$1", [delivered.deliveries[0]!.id]);
    const forged = await request(server).post(`/demo-receiver/${row.endpoint_id}`).set("Content-Type", "application/json")
      .set("X-Aether-Event-Id", row.event_id).set("X-Aether-Signature", `t=${Date.now()},v1=${"0".repeat(64)}`).send("{}");
    expect(forged.status).toBe(401);
  }, 30_000);

  it("caps the total writes of one sandbox, including its API keys, without affecting others", async () => {
    const [a, b] = [await visit(), await visit()];
    const key = await a.post("/api/credentials", { label: "Writer", scope: "payments:write" });
    const { redisClient } = await import("../src/infra/clients.js");
    const [counter] = await redisClient.keys(`aetherpay:sandbox:${a.opened.body.merchantId}:*`);
    await redisClient.set(counter!, "500", "PX", 60_000);
    expect((await a.post(intents, { amount: "1000", currency: "USD" })).status).toBe(429);
    const viaKey = await request(server).post(intents).set("X-Forwarded-For", "198.51.100.11").set("Authorization", `Bearer ${key.body.token}`)
      .set("Idempotency-Key", randomUUID()).send({ amount: "1000", currency: "USD" });
    expect(viaKey.status).toBe(429);
    expect((await a.get("/api/payment-intents")).status).toBe(200);
    expect((await b.post(intents, { amount: "1000", currency: "USD" })).status).toBe(201);
  }, 30_000);

  it("expires sandbox access and credentials, and enforces the daily limit", async () => {
    const a = await visit();
    const key = await a.post("/api/credentials", { label: "Visitor key", scope: "payments:read" });
    expect(new Date(key.body.expiresAt).getTime()).toBe(new Date(a.opened.body.expiresAt).getTime());
    const useKey = () => request(server).get("/api/payment-intents").set("X-Forwarded-For", "198.51.100.10").set("Authorization", `Bearer ${key.body.token}`);
    expect((await useKey()).status).toBe(200);
    const { merchantId } = a.opened.body;
    await pool.query("UPDATE demo_sandboxes SET expires_at=NOW() WHERE merchant_id=$1", [merchantId]);
    await pool.query("UPDATE merchant_api_keys SET expires_at=NOW() WHERE merchant_id=$1", [merchantId]);
    await closeExpired();
    expect((await useKey()).status).toBe(401);
    expect((await a.get("/api/auth/session")).status).toBe(401);
    expect((await pool.query("SELECT 1 FROM webhook_endpoints WHERE merchant_id=$1 AND active", [merchantId])).rowCount).toBe(0);
    expect((await visit()).opened.body.code).toBe("demo_capacity_reached");
  }, 30_000);
});
