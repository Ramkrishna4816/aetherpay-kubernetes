import { describe, it, expect, vi } from "vitest";
import { Effect } from "effect";
import type { Pool } from "pg";
import { signWebhookPayload, verifyWebhookSignature } from "../src/webhook/signer.js";
import { dispatchWebhook } from "../src/webhook/dispatcher.js";
import { createWebhookService } from "../src/webhook/lifecycle.js";

it("rejects startup with the wrong signing key before changing legacy endpoints", async () => {
  const endpointUrl = "http://127.0.0.1:4001/api/webhook";
  const key = "28".repeat(32);
  const legacy = { id: "whe_legacy", secret: "whsec_legacy_fixture" };
  const query = vi.fn();
  const pool = { query } as unknown as Pool;
  const matching = createWebhookService(pool, { encryptionKey: key, demoEndpoint: endpointUrl });
  query.mockResolvedValueOnce({ rows: [{ id: "whe_unused", endpoint_url: endpointUrl, active: true, created_at: new Date() }] });
  await matching.createEndpoint("demo", endpointUrl);
  const [encryptedId, , , encryptedSecret] = query.mock.calls[0]![1];
  const endpoints = [legacy, { id: encryptedId, secret: encryptedSecret }];
  query.mockClear();
  query.mockResolvedValueOnce({ rows: endpoints });

  const mismatched = createWebhookService(pool, { encryptionKey: "f9".repeat(32) });
  await expect(mismatched.prepare()).rejects.toThrow("WEBHOOK_ENCRYPTION_KEY cannot unlock");
  expect(query).toHaveBeenCalledTimes(1);

  query.mockClear();
  query.mockResolvedValueOnce({ rows: endpoints }).mockResolvedValueOnce({ rowCount: 1 });
  await expect(matching.prepare()).resolves.toBeUndefined();
  expect(query).toHaveBeenNthCalledWith(2, expect.stringMatching(/^UPDATE webhook_endpoints/), [
    expect.stringMatching(/^aether:aes256gcm:v1\./), legacy.id, legacy.secret,
  ]);
});

describe("Day 9: Webhook Dispatcher & HMAC SHA-256 Signatures", () => {
  const secret = "whsec_test_secret_key_849204";
  const payload = {
    id: "evt_test_001",
    event: "payment_intent.succeeded",
    data: { intentId: "pi_101", amount: "5000", currency: "USD" },
  };

  it("signs and verifies a valid webhook payload", () => {
    const { header } = signWebhookPayload(payload, secret);
    expect(verifyWebhookSignature({ payload, signatureHeader: header, secret })).toBe(true);
  });

  it("rejects tampered payload data", () => {
    const { header } = signWebhookPayload(payload, secret);
    const tamperedPayload = { ...payload, data: { ...payload.data, amount: "99999" } };
    expect(verifyWebhookSignature({ payload: tamperedPayload, signatureHeader: header, secret })).toBe(false);
  });

  it("rejects expired payloads (replay attack mitigation)", () => {
    const sixMinutesAgo = Date.now() - 360000;
    const { header } = signWebhookPayload(payload, secret, sixMinutesAgo);
    expect(verifyWebhookSignature({ payload, signatureHeader: header, secret, toleranceMs: 300000 })).toBe(false);
  });

  it("dispatches webhook with exponential retry until merchant server responds 200 OK", async () => {
    let attempts = 0;
    const mockFetch = async () => {
      attempts++;
      if (attempts < 3) return { ok: false, status: 503 } as any;
      return { ok: true, status: 200 } as any;
    };
    const status = await Effect.runPromise(dispatchWebhook({
      endpointUrl: "https://merchant.example.com/webhooks",
      event: payload as any,
      secret,
      fetchFn: mockFetch as any,
    }));
    expect(status).toBe(200);
    expect(attempts).toBe(3);
  });

  it("does not retry permanent merchant 4xx responses", async () => {
    let attempts = 0;
    const mockFetch = async () => {
      attempts++;
      return { ok: false, status: 400 } as any;
    };
    const result = await Effect.runPromise(Effect.either(dispatchWebhook({
      endpointUrl: "https://merchant.example.com/webhooks",
      event: payload as any,
      secret,
      fetchFn: mockFetch as any,
    })));
    expect(result._tag).toBe("Right");
    if (result._tag === "Right") expect(result.right).toBe(400);
    expect(attempts).toBe(1);
  });
});
