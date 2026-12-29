import { createCipheriv, randomBytes } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRuntimeConfig } from "../src/infra/runtimeConfig.js";
import { createWebhookService } from "../src/webhook/lifecycle.js";
import { createDemoReceiver, registerDemoReceiver } from "../src/webhook/receiver.js";
import { signWebhookPayload } from "../src/webhook/signer.js";

const key = "5a".repeat(32);
const secret = "whsec_receiver_fixture";
const event = { id: "evt_1", event: "payment.captured", data: { intentId: "pi_1", amount: "4200" } };

const stored = (endpointId: string) => {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), nonce);
  cipher.setAAD(Buffer.from(endpointId));
  const text = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["aether:aes256gcm:v1", nonce.toString("hex"), cipher.getAuthTag().toString("hex"), text.toString("hex")].join(".");
};

function receiver(row: object | null = {}) {
  const query = vi.fn(async () => ({ rows: row ? [{ endpoint_url: "demo-receiver:healthy", secret: stored("whe_1"), attempt: 1, event_type: event.event, in_progress: true, ...row }] : [] }));
  const app = createDemoReceiver(createWebhookService({ query } as never, { encryptionKey: key }));
  const deliver = (options: { body?: string; signature?: string | null; eventId?: string | null; headers?: Record<string, string>; path?: string } = {}) => {
    const body = options.body ?? JSON.stringify(event);
    const headers: Record<string, string> = { "Content-Type": "application/json", ...options.headers };
    if (options.eventId !== null) headers["X-Aether-Event-Id"] = options.eventId ?? event.id;
    if (options.signature !== null) headers["X-Aether-Signature"] = options.signature ?? signWebhookPayload(body, secret).header;
    return request(app).post(options.path ?? "/demo-receiver/whe_1").set(headers).send(body);
  };
  return { app, query, deliver };
}
afterEach(() => { vi.restoreAllMocks(); });

describe("demo webhook receiver", () => {
  it("accepts a correctly signed delivery that is in progress", async () => {
    expect((await receiver().deliver()).status).toBe(200);
    expect((await receiver({ endpoint_url: "demo-receiver:recovering" }).deliver()).status).toBe(503);
    expect((await receiver({ endpoint_url: "demo-receiver:rejecting" }).deliver()).status).toBe(422);
  });

  it("rejects missing, forged, altered and expired signatures", async () => {
    const { deliver } = receiver();
    expect((await deliver({ signature: null })).status).toBe(400);
    expect((await deliver({ eventId: null })).status).toBe(400);
    const altered = JSON.stringify({ ...event, data: { ...event.data, amount: "1" } });
    const five = 5 * 60_000 + 1000;
    for (const signature of [
      `t=${Date.now()},v1=${"0".repeat(64)}`, "garbage",
      signWebhookPayload(altered, secret).header, signWebhookPayload(JSON.stringify(event), "whsec_other").header,
      signWebhookPayload(JSON.stringify(event), secret, Date.now() - five).header, signWebhookPayload(JSON.stringify(event), secret, Date.now() + five).header,
    ]) expect((await deliver({ signature })).status, signature).toBe(401);
  });

  it("refuses a captured request once the delivery has finished", async () => {
    expect((await receiver({ in_progress: false }).deliver()).status).toBe(409);
    // The signature is judged first, so an unsigned caller learns nothing about delivery state.
    expect((await receiver({ in_progress: false }).deliver({ signature: `t=${Date.now()},v1=${"0".repeat(64)}` })).status).toBe(401);
  });

  it("validates signed payloads against the recorded event", async () => {
    const { deliver } = receiver();
    for (const body of ["not json", "null", "[]", "{}", JSON.stringify({ ...event, id: "evt_2" }), JSON.stringify({ ...event, event: "payment.refunded" }),
      JSON.stringify({ ...event, data: null }), JSON.stringify({ ...event, data: [] })]) {
      expect((await deliver({ body })).status, body).toBe(400);
    }
    expect((await deliver({ body: JSON.stringify({ ...event, pad: "x".repeat(70_000) }) })).status).toBe(413);
    expect((await deliver({ headers: { "Content-Type": "text/plain" } })).status).toBe(400);
  });

  it("knows only the built-in receivers", async () => {
    expect((await receiver(null).deliver()).status).toBe(404);
    expect((await receiver({ endpoint_url: "https://merchant.example/hook" }).deliver()).status).toBe(404);
  });

  it("refuses anything that arrived through a proxy, before reading the database", async () => {
    const { deliver, query } = receiver();
    for (const name of ["X-Forwarded-For", "X-Real-IP", "X-Forwarded-Proto", "X-Forwarded-Host", "Forwarded"]) {
      expect((await deliver({ headers: { [name]: "127.0.0.1" } })).status, name).toBe(404);
    }
    expect(query).not.toHaveBeenCalled();
  });

  it("serves nothing else on its private listener", async () => {
    const { app } = receiver();
    for (const path of ["/", "/live", "/ready", "/metrics", "/api/demo", "/demo-receiver/whe_1"]) expect((await request(app).get(path)).status, path).toBe(404);
  });

  it("does not log secrets, signatures or payloads when something fails", async () => {
    const logs = (["log", "warn", "error", "info"] as const).map(level => vi.spyOn(console, level).mockImplementation(() => undefined));
    const receiveDemo = vi.fn(async () => { throw new Error(`database failed for ${secret} ${JSON.stringify(event)}`); });
    const response = await request(createDemoReceiver({ receiveDemo })).post("/demo-receiver/whe_1")
      .set({ "Content-Type": "application/json", "X-Aether-Event-Id": event.id, "X-Aether-Signature": signWebhookPayload(JSON.stringify(event), secret).header }).send(JSON.stringify(event));
    expect([response.status, response.text]).toEqual([500, ""]);
    const written = JSON.stringify(logs.flatMap(log => log.mock.calls));
    expect(written).toContain("demo_receiver_failed");
    for (const value of [secret, "4200", "pi_1", "v1="]) expect(written).not.toContain(value);
  });

  it("is private when one process runs both roles, and shared only when they are separate", () => {
    expect(loadRuntimeConfig({}).demoReceiver).toBe("off");
    const combined = loadRuntimeConfig({ DEMO_MODE: "true" });
    expect([combined.demoReceiver, combined.webhookOptions.receiverOrigin]).toEqual(["private", "http://127.0.0.1:3002"]);
    expect(loadRuntimeConfig({ DEMO_MODE: "true", APP_ROLE: "api" }).demoReceiver).toBe("shared");
    expect(loadRuntimeConfig({ DEMO_MODE: "true", DEMO_RECEIVER_ORIGIN: "http://api:3000" }).demoReceiver).toBe("shared");
    expect(() => loadRuntimeConfig({ DEMO_MODE: "true", PORT: "3002" })).toThrow("differ from PORT");
  });

  it("still refuses proxied requests when it shares the API port", async () => {
    const receiveDemo = vi.fn(async () => 200);
    const app = express();
    registerDemoReceiver(app, { receiveDemo });
    const send = () => request(app).post("/demo-receiver/whe_1").set({ "Content-Type": "application/json", "X-Aether-Event-Id": "e", "X-Aether-Signature": "s" });
    expect((await send().set("X-Forwarded-For", "203.0.113.1").send("{}")).status).toBe(404);
    expect(receiveDemo).not.toHaveBeenCalled();
    expect((await send().send("{}")).status).toBe(200);
  });
});
