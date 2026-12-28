import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Authorized, MinorUnits, PaymentIntentId, RequiresPaymentMethod } from "../src/domain/paymentIntent.js";
import { makeSqlPaymentIntentRepository } from "../src/engine/paymentIntentRepository.js";
import { buildPaymentEvent, makeSqlEventRepository } from "../src/events.js";
import { initDatabase } from "../src/infra/initDb.js";
import type { DatabaseSchema } from "../src/ledger/schema.js";
import { createWebhookService, startWebhookWorker } from "../src/webhook/lifecycle.js";
import { verifyWebhookSignature, signWebhookPayload } from "../src/webhook/signer.js";
import type { sendWebhook } from "../src/webhook/transport.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const receiver = "http://127.0.0.1:4001/api/webhook";
const settings = { demoEndpoint: receiver, encryptionKey: "71".repeat(32), initialRetryMs: 1000 };

describe.skipIf(!databaseUrl)("PostgreSQL webhook lifecycle", () => {
  const schema = `test_webhooks_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  let schemaCreated = false;

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    schemaCreated = true;
    await initDatabase(pool);
  });
  afterAll(async () => {
    await pool.end();
    try {
      if (schemaCreated) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });

  const recordEvent = async (merchant: string, id = `evt_${randomUUID()}`) => {
    const intentId = `pi_${randomUUID()}`;
    await pool.query(`
      INSERT INTO payment_intents (id, merchant_id, amount, currency, status, state_json, created_at, updated_at)
      VALUES ($1, $2, 100, 'USD', 'Created', '{}', NOW(), NOW())
    `, [intentId, merchant]);
    await pool.query(`
      INSERT INTO payment_events (id, intent_id, event_type, payload_json, created_at)
      VALUES ($1, $2, 'payment.created', $3, NOW())
    `, [id, intentId, JSON.stringify({ intentId, amount: "100" })]);
    return id;
  };

  it("atomically fans out an outbox event once, enforces tenant ownership and stores ciphertext", async () => {
    const merchant = "webhook-atomic";
    const service = createWebhookService(pool, settings);
    const endpoint = await service.createEndpoint(merchant, receiver);
    await service.createEndpoint("unrelated-merchant", receiver);
    const id = await recordEvent(merchant, "evt_rollback_fixture");
    await pool.query("ALTER TABLE webhook_deliveries ADD CONSTRAINT forced_fixture_failure CHECK (event_id <> 'evt_rollback_fixture')");
    try {
      await expect(service.publishBatch()).rejects.toThrow();
      const stillPending = await pool.query("SELECT published_at FROM payment_events WHERE id = $1", [id]);
      expect(stillPending.rows[0]?.published_at).toBeNull();
    } finally {
      await pool.query("ALTER TABLE webhook_deliveries DROP CONSTRAINT forced_fixture_failure");
    }

    const publisherAfterRestart = createWebhookService(pool, settings);
    const counts = await Promise.all([publisherAfterRestart.publishBatch(), service.publishBatch()]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    const deliveries = await service.listDeliveries(merchant);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ endpointId: endpoint.id, eventId: id, status: "pending" });
    expect(await service.listDeliveries("unrelated-merchant")).toEqual([]);
    expect(await service.getDelivery("unrelated-merchant", deliveries[0]!.id)).toBeNull();
    expect(await service.replayDelivery("unrelated-merchant", deliveries[0]!.id)).toBe("not_found");
    expect(await service.setEndpointActive("unrelated-merchant", endpoint.id, false)).toBeNull();
    expect((await service.listEndpoints(merchant))[0]).not.toHaveProperty("signingSecret");
    const stored = await pool.query("SELECT secret FROM webhook_endpoints WHERE id = $1", [endpoint.id]);
    expect(stored.rows[0]?.secret).toMatch(/^aether:aes256gcm:v1\./);
    expect(stored.rows[0]?.secret).not.toContain(endpoint.signingSecret);
    // Complete this tenant's queued work before the next case shares the worker.
    await createWebhookService(pool, { ...settings, send: async () => 200 }).deliverNext();
  });

  it("records retry delay, dead letters permanent errors and preserves attempt history on replay", async () => {
    const merchant = "webhook-replay";
    const send = vi.fn<typeof sendWebhook>()
      .mockResolvedValueOnce(503).mockResolvedValueOnce(400).mockResolvedValueOnce(204);
    const service = createWebhookService(pool, { ...settings, send });
    const endpoint = await service.createEndpoint(merchant, receiver);
    const eventId = await recordEvent(merchant);
    await service.publishBatch();
    expect(await service.deliverNext()).toBe(true);
    const [pending] = await service.listDeliveries(merchant, { status: "pending" });
    expect(pending).toMatchObject({ attempts: 1, lastStatusCode: 503, lastError: "HTTP_RETRYABLE" });
    expect(pending!.nextAttemptAt!.getTime()).toBeGreaterThan(pending!.updatedAt.getTime());
    expect(await service.deliverNext()).toBe(false);
    expect(await service.replayDelivery(merchant, pending!.id)).toBe("not_replayable");
    await pool.query("UPDATE webhook_deliveries SET next_attempt_at = NOW() WHERE id = $1", [pending!.id]);
    expect(await service.deliverNext()).toBe(true);
    expect((await service.getDelivery(merchant, pending!.id))?.status).toBe("dead_letter");
    expect(await service.replayDelivery(merchant, pending!.id)).toBe("queued");
    expect(await service.deliverNext()).toBe(true);
    const delivered = await service.getDelivery(merchant, pending!.id);
    expect(delivered).toMatchObject({ eventId, status: "delivered", attempts: 3, lastError: null });
    expect(delivered?.history.map(attempt => attempt.outcome)).toEqual(["DELIVERED", "HTTP_REJECTED", "HTTP_RETRYABLE"]);
    const messages = send.mock.calls.map(call => call[0]);
    expect(messages.map(message => message.eventId)).toEqual([eventId, eventId, eventId]);
    expect(new Set(messages.map(message => message.body)).size).toBe(1);
    expect(messages[0]?.secret).toBe(endpoint.signingSecret);
    const signed = signWebhookPayload(messages[0]!.body, endpoint.signingSecret);
    expect(verifyWebhookSignature({ payload: messages[0]!.body, signatureHeader: signed.header, secret: endpoint.signingSecret })).toBe(true);
  });

  it("recovers an abandoned send and fences the original worker's late acknowledgement", async () => {
    const merchant = "webhook-recovery";
    let completeFirstAttempt!: (status: number) => void;
    let started!: () => void;
    const waitingToSend = new Promise<void>(resolve => { started = resolve; });
    const firstSend = vi.fn(async () => {
      started();
      return new Promise<number>(resolve => { completeFirstAttempt = resolve; });
    });
    const firstWorker = createWebhookService(pool, { ...settings, send: firstSend });
    await firstWorker.createEndpoint(merchant, receiver);
    const id = await recordEvent(merchant);
    await firstWorker.publishBatch();
    const unfinished = firstWorker.deliverNext();
    await Promise.race([
      waitingToSend,
      unfinished.then(() => { throw new Error("The worker returned without starting the pending send"); }),
    ]);
    try {
      const [leased] = await firstWorker.listDeliveries(merchant);
      expect(leased?.status).toBe("sending");
      const secondSend = vi.fn(async () => 202);
      const secondWorker = createWebhookService(pool, { ...settings, send: secondSend });
      expect(await secondWorker.deliverNext()).toBe(false);
      await pool.query("UPDATE webhook_deliveries SET lease_until = NOW() WHERE id = $1", [leased!.id]);
      expect(await secondWorker.deliverNext()).toBe(true);
      expect(secondSend).toHaveBeenCalledWith(expect.objectContaining({ eventId: id }));
    } finally {
      completeFirstAttempt(400);
      await unfinished;
    }
    const [delivery] = await firstWorker.listDeliveries(merchant);
    const detail = await firstWorker.getDelivery(merchant, delivery!.id);
    expect(detail).toMatchObject({ status: "delivered", lastStatusCode: 202, attempts: 2 });
    expect(detail?.history.map(attempt => attempt.outcome)).toEqual(["DELIVERED", "LEASE_EXPIRED"]);
  });

  it("starts both database workers and stops them cleanly", async () => {
    const service = createWebhookService(pool, { ...settings, send: async () => 200 });
    const merchant = "webhook-background";
    await service.createEndpoint(merchant, receiver);
    await recordEvent(merchant);
    const worker = startWebhookWorker(service, { pollMs: 10 });
    try {
      await vi.waitFor(async () => {
        expect((await service.listDeliveries(merchant))[0]?.status).toBe("delivered");
      });
      const { heartbeat } = await service.health();
      expect(heartbeat.publisher).toBeInstanceOf(Date);
      expect(heartbeat.delivery).toBeInstanceOf(Date);
    } finally {
      await worker.stop();
    }
  });

  it("uses the endpoint database clock for outbox ordering despite older application timestamps", async () => {
    const service = createWebhookService(pool, settings);
    const merchant = "webhook-clock-skew";
    const subscription = await service.createEndpoint(merchant, receiver);
    const db = new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) });
    const payments = makeSqlPaymentIntentRepository(db);
    const intentId = PaymentIntentId(`pi_${randomUUID()}`);
    const amount = MinorUnits(100n);
    const applicationTime = new Date("2000-01-01T00:00:00.000Z");
    const intent = new RequiresPaymentMethod({ intentId, amount, currency: "USD", createdAt: applicationTime });
    await Effect.runPromise(payments.create(intent, merchant));
    const authorized = new Authorized({
      intentId, amount, currency: "USD", authorizedAt: applicationTime,
      gatewayTransactionId: "stripe_clock_skew", acquirerId: "STRIPE",
    });
    const event = { ...buildPaymentEvent(authorized, "payment.authorized"), createdAt: applicationTime };
    await Effect.runPromise(payments.set(intentId, authorized, event, [], intent));
    const standalone = { ...event, id: `evt_${randomUUID()}` };
    await Effect.runPromise(makeSqlEventRepository(db).append(standalone));

    const lateSubscription = await service.createEndpoint(merchant, receiver);
    await service.publishBatch();
    const deliveries = await service.listDeliveries(merchant);
    expect(deliveries.map(delivery => delivery.endpointId)).toEqual(Array(3).fill(subscription.id));
    expect(deliveries.map(delivery => delivery.eventId).sort())
      .toEqual([`evt_${intentId}_created`, event.id, standalone.id].sort());
    expect(deliveries.some(delivery => delivery.endpointId === lateSubscription.id)).toBe(false);
  });
});
