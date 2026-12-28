import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { makeMerchantRegistry, merchantChaos, updateAcquirerChaos } from "../src/gateway/chaos.js";
import { loadRuntimeConfig } from "../src/infra/runtimeConfig.js";
import { sendWebhook, validateWebhookEndpoint } from "../src/webhook/transport.js";

describe("demo configuration and isolation", () => {
  it("keeps demo mode and its private receiver off unless enabled", () => {
    const off = loadRuntimeConfig({ DEMO_RECEIVER_ORIGIN: "http://api:3000" });
    expect(off.demo).toBe(false);
    expect(off.webhookOptions).not.toHaveProperty("receiverOrigin");
    const on = loadRuntimeConfig({ DEMO_MODE: "true", DEMO_RECEIVER_ORIGIN: "http://api:3000" });
    expect(on.webhookOptions).toMatchObject({ receiverOrigin: "http://api:3000" });
    expect(() => loadRuntimeConfig({ DEMO_MODE: "true", DEMO_RECEIVER_ORIGIN: "http://api:3000/path" })).toThrow(/exact origin/);
    expect(() => loadRuntimeConfig({ DEMO_DAILY_LIMIT: "0" })).toThrow();
  });

  it("scopes fault settings to a merchant and bounds remembered merchants", () => {
    updateAcquirerChaos("chaos_a", "STRIPE", { failureRate: 1 });
    expect(merchantChaos("chaos_a").STRIPE).toEqual({ latencyMs: 0, failureRate: 1, forceDecline: false });
    expect(merchantChaos("chaos_b").STRIPE.failureRate).toBe(0);
    let created = 0;
    const registry = makeMerchantRegistry(() => ++created, 2);
    expect([registry("a"), registry("b"), registry("a"), registry("c"), registry("a"), registry("b")]).toEqual([1, 2, 1, 3, 1, 4]);
  });

  it("lets only the exact receiver origin and path bypass the public-address rule", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => { paths.push(req.url ?? ""); res.writeHead(204).end(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const receiverOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = (endpoint: string, origin?: string) => sendWebhook({
      endpoint, eventId: "evt_test", body: "{}", secret: "test-secret", timeoutMs: 2000, ...(origin ? { receiverOrigin: origin } : {}),
    });
    try {
      expect(await send(`${receiverOrigin}/demo-receiver/abc`, receiverOrigin)).toBe(204);
      await expect(send(`${receiverOrigin}/demo-receiver/abc`)).rejects.toThrow();
      await expect(send(`${receiverOrigin}/metrics`, receiverOrigin)).rejects.toThrow();
      await expect(send(`${receiverOrigin}/demo-receiver/../metrics`, receiverOrigin)).rejects.toThrow();
      await expect(send("http://127.0.0.1:1/demo-receiver/abc", receiverOrigin)).rejects.toThrow();
      await expect(validateWebhookEndpoint(`${receiverOrigin}/demo-receiver/abc`)).rejects.toThrow();
      expect(paths).toEqual(["/demo-receiver/abc"]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
