import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { verifyWebhookSignature } from "../src/webhook/signer.js";
import { canonicalDemoEndpoint, isPublicWebhookAddress, sendWebhook, validateWebhookEndpoint } from "../src/webhook/transport.js";

describe("Webhook endpoint policy and HTTP transport", () => {
  it("permits public address ranges and rejects nonpublic IPv4 and IPv6 addresses", () => {
    for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) {
      expect(isPublicWebhookAddress(address)).toBe(true);
    }
    for (const address of [
      "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.1.1", "172.16.0.1", "192.168.1.1",
      "198.18.0.1", "203.0.113.1", "224.0.0.1", "::1", "::ffff:10.0.0.1", "fc00::1", "fe80::1", "2001:db8::1",
    ]) {
      expect(isPublicWebhookAddress(address)).toBe(false);
    }
  });

  it("accepts only the explicitly configured HTTP loopback demo endpoint", async () => {
    const demo = canonicalDemoEndpoint("http://127.0.0.1:4001/api/webhook");
    expect(await validateWebhookEndpoint(demo, demo)).toBe(demo);
    await expect(validateWebhookEndpoint(demo)).rejects.toThrow("public HTTPS URL");
    await expect(validateWebhookEndpoint("http://127.0.0.1:4001/other", demo)).rejects.toThrow("public HTTPS URL");
    const nonLoopbackDemo = "http://192.0.2.1:4001/api/webhook";
    await expect(validateWebhookEndpoint(nonLoopbackDemo, nonLoopbackDemo)).rejects.toThrow("public HTTPS URL");
    await expect(validateWebhookEndpoint("https://8.8.8.8:444/webhook", demo)).rejects.toThrow("public HTTPS URL");
    await expect(validateWebhookEndpoint("https://member:secret@8.8.8.8/webhook", demo)).rejects.toThrow("public HTTPS URL");
    await expect(validateWebhookEndpoint("https://127.0.0.1/webhook", demo)).rejects.toThrow("public HTTPS URL");
  });

  it("sends the signed bytes, caps request time and returns a redirect without following it", async () => {
    const secret = "transport-test-signing-secret";
    const body = "{ \"id\": \"evt_transport\" }";
    const seen: string[] = [];
    let signedRequest = false;
    const receiver = createServer((request, response) => {
      const path = request.url ?? "";
      seen.push(path);
      if (path === "/slow") return;
      request.setEncoding("utf8");
      let rawBody = "";
      request.on("data", chunk => { rawBody += chunk; });
      request.on("end", () => {
        signedRequest = rawBody === body && request.headers["x-aether-event-id"] === "evt_transport" &&
          verifyWebhookSignature({ payload: rawBody, secret, signatureHeader: String(request.headers["x-aether-signature"]) });
        if (path === "/redirect") response.writeHead(302, { Location: "/unvisited" }).end();
        else response.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      receiver.once("error", reject);
      receiver.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = receiver.address();
      if (!address || typeof address === "string") throw new Error("Missing test receiver port");
      const send = (path: string, timeoutMs: number) => {
        const endpoint = `http://127.0.0.1:${address.port}${path}`;
        return sendWebhook({ endpoint, demoEndpoint: endpoint, body, secret, eventId: "evt_transport", timeoutMs });
      };
      expect(await send("/delivery", 10_000)).toBe(204);
      expect(signedRequest).toBe(true);
      expect(await send("/redirect", 10_000)).toBe(302);
      expect(signedRequest).toBe(true);
      expect(seen).toEqual(["/delivery", "/redirect"]);

      await expect(send("/slow", 2000)).rejects.toMatchObject({ name: "AbortError", cause: { name: "TimeoutError" } });
      expect(seen).toEqual(["/delivery", "/redirect", "/slow"]);
    } finally {
      await new Promise<void>(resolve => {
        receiver.close(() => resolve());
        receiver.closeAllConnections();
      });
    }
  }, 25_000);
});
