import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeClientAddress, parseTrustedProxies } from "../src/api/clientAddress.js";
import { clientNetwork, makeRedisRateLimiter } from "../src/api/rateLimit.js";
import { loadRuntimeConfig } from "../src/infra/runtimeConfig.js";

const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve)))); });

/** A real limiter on a real socket, so the peer is genuinely 127.0.0.1. Redis is replaced by a counter. */
async function limited(env: NodeJS.ProcessEnv, limit = 2) {
  const config = loadRuntimeConfig(env);
  const counts = new Map<string, number>();
  const redis = { eval: async (_script: string, _keys: number, key: string) => { counts.set(key, (counts.get(key) ?? 0) + 1); return [counts.get(key), 60_000]; } };
  const warn = vi.fn();
  const address = makeClientAddress({ ...config.clientAddress, warn });
  const app = express();
  app.set("trust proxy", config.clientAddress.header ? false : config.clientAddress.trustedProxy ?? (config.trustProxyHops || false));
  app.use(makeRedisRateLimiter(redis as never, { limit, windowMs: 3_600_000, identity: req => clientNetwork(address(req)) }));
  app.get("/", (req, res) => { res.json({ address: address(req) }); });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { warn, visit: (headers: Record<string, string> = {}) => request(url).get("/").set(headers) };
}
const loopbackProxy = { TRUSTED_PROXIES: "127.0.0.0/8" };
const otherProxy = { TRUSTED_PROXIES: "100.64.0.0/10" };
const realIp = { CLIENT_IP_HEADER: "x-real-ip" };

describe("visitor identity for rate limits", () => {
  it("uses the connection for direct requests and ignores every forwarding header", async () => {
    const { visit } = await limited({});
    expect((await visit()).body.address).toBe("127.0.0.1");
    expect((await visit({ "X-Forwarded-For": "203.0.113.1", "X-Real-IP": "203.0.113.2" })).body.address).toBe("127.0.0.1");
    expect((await visit({ "X-Forwarded-For": "203.0.113.3", Forwarded: "for=203.0.113.4" })).status).toBe(429);
  });

  it("counts visitors behind several trusted proxies separately", async () => {
    const { visit } = await limited({ TRUSTED_PROXIES: "127.0.0.1, 172.71.0.0/16, 100.64.0.0/10" });
    const through = (visitor: string) => visit({ "X-Forwarded-For": `${visitor}, 172.71.1.1, 100.64.0.7` });
    for (let index = 1; index <= 7; index += 1) {
      const response = await through(`203.0.113.${index}`);
      expect([response.status, response.body.address]).toEqual([200, `203.0.113.${index}`]);
    }
    await through("203.0.113.1");
    expect((await through("203.0.113.1")).status).toBe(429);
    expect((await through("203.0.113.8")).status).toBe(200);
  });

  it("does not let a visitor prepend an address to a trusted chain", async () => {
    const { visit } = await limited(loopbackProxy);
    for (const forged of ["198.51.100.1", "198.51.100.2"]) {
      expect((await visit({ "X-Forwarded-For": `${forged}, 203.0.113.9` })).body.address).toBe("203.0.113.9");
    }
    expect((await visit({ "X-Forwarded-For": "198.51.100.3, 203.0.113.9" })).status).toBe(429);
  });

  it("ignores headers from an untrusted proxy", async () => {
    for (const env of [otherProxy, { ...otherProxy, ...realIp }]) {
      const { visit } = await limited(env);
      for (const index of [1, 2]) {
        expect((await visit({ "X-Forwarded-For": `203.0.113.${index}`, "X-Real-IP": `203.0.113.${index}` })).body.address).toBe("127.0.0.1");
      }
      expect((await visit({ "X-Forwarded-For": "203.0.113.3", "X-Real-IP": "203.0.113.3" })).status).toBe(429);
    }
  });

  it("separates visitors by the header that a trusted platform sets, and only that header", async () => {
    const { visit, warn } = await limited({ ...loopbackProxy, ...realIp });
    for (let index = 1; index <= 7; index += 1) expect((await visit({ "X-Real-IP": `203.0.113.${index}` })).status).toBe(200);
    // The visitor controls X-Forwarded-For here, and it changes nothing.
    expect((await visit({ "X-Real-IP": "203.0.113.1", "X-Forwarded-For": "198.51.100.1" })).body.address).toBe("203.0.113.1");
    expect((await visit({ "X-Real-IP": "203.0.113.1", "X-Forwarded-For": "198.51.100.2" })).status).toBe(429);
    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back to the shared proxy address when the header is missing or malformed", async () => {
    const { visit, warn } = await limited({ ...loopbackProxy, ...realIp }, 100);
    for (const value of ["203.0.113.1, 203.0.113.2", "not-an-address", "203.0.113.1:443", ""]) {
      expect((await visit({ "X-Real-IP": value })).body.address, value).toBe("127.0.0.1");
    }
    expect((await visit()).body.address).toBe("127.0.0.1");
    expect(warn).toHaveBeenCalledExactlyOnceWith("invalid_header", "127.0.0.1");
  });

  it("never uses an invalid forwarded address as an identity", async () => {
    const { visit } = await limited(loopbackProxy);
    expect((await visit({ "X-Forwarded-For": "x".repeat(200) })).body.address).toBe("127.0.0.1");
  });
});

describe("trusted proxy settings", () => {
  it("matches IPv4, IPv6 and IPv4-mapped peers", () => {
    const trusted = parseTrustedProxies("100.64.0.0/10, fd00::/8, 192.0.2.7");
    for (const peer of ["100.64.0.1", "::ffff:100.127.255.254", "fd12:3456::1", "192.0.2.7"]) expect(trusted(peer), peer).toBe(true);
    for (const peer of ["100.128.0.1", "2001:db8::1", "192.0.2.8", "", "junk", undefined]) expect(trusted(peer), String(peer)).toBe(false);
  });

  it("refuses ranges that would trust ordinary visitors, and ambiguous combinations", () => {
    for (const value of ["0.0.0.0/0", "::/0", "1.0.0.0/7", "10.0.0.0/33", "10.0.0.0/", "10.0.0.0/8/8", "true", "loopback", "1"]) {
      expect(() => loadRuntimeConfig({ TRUSTED_PROXIES: value }), value).toThrow("TRUSTED_PROXIES");
    }
    expect(() => loadRuntimeConfig({ ...loopbackProxy, TRUST_PROXY_HOPS: "1" })).toThrow("not both");
    expect(() => loadRuntimeConfig(realIp)).toThrow("requires TRUSTED_PROXIES");
    expect(() => loadRuntimeConfig({ ...loopbackProxy, CLIENT_IP_HEADER: "x-client-ip" })).toThrow("only x-real-ip");
  });
});
