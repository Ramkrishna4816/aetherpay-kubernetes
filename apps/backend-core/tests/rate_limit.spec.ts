import { describe, it, expect, vi } from "vitest";
import { clientNetwork, makeRedisRateLimiter } from "../src/api/rateLimit.js";

const makeResponse = () => {
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: 200,
    body: undefined,
    setHeader: (name: string, value: string) => { headers[name] = value; return res; },
    get: (name: string) => headers[name],
    status: (code: number) => { res.statusCode = code; return res; },
    json: (body: unknown) => { res.body = body; return res; },
  };
  return { res, headers };
};

describe("Redis-backed write rate limiting", () => {
  it("allows requests within the shared Redis window and sets remaining quota", async () => {
    const redis = { eval: vi.fn().mockResolvedValue([2, 30_000]) } as any;
    const { res, headers } = makeResponse();
    const next = vi.fn();
    makeRedisRateLimiter(redis, { limit: 5, windowMs: 60_000 })({ ip: "127.0.0.1", socket: {} } as any, res, next);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(next).toHaveBeenCalledOnce();
    expect(headers["RateLimit-Remaining"]).toBe("3");
    expect(redis.eval).toHaveBeenCalledOnce();
  });

  it("returns 429 with Retry-After after the limit is exceeded", async () => {
    const redis = { eval: vi.fn().mockResolvedValue([6, 2500]) } as any;
    const { res, headers } = makeResponse();
    const next = vi.fn();
    makeRedisRateLimiter(redis, { limit: 5, windowMs: 60_000 })({ ip: "127.0.0.1", socket: {} } as any, res, next);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(res.statusCode).toBe(429);
    expect(headers["Retry-After"]).toBe("3");
    expect(next).not.toHaveBeenCalled();
  });

  it("counts an IPv6 /64 as one client and keeps IPv4 addresses separate", () => {
    const network = "2001:db8:1:2::/64";
    for (const address of ["2001:db8:1:2::1", "2001:DB8:1:2:ffff:ffff:ffff:ffff", "2001:0db8:0001:0002::abcd"]) expect(clientNetwork(address)).toBe(network);
    expect(clientNetwork("2001:db8:1:3::1")).not.toBe(network);
    expect(clientNetwork("::1")).toBe("0:0:0:0::/64");
    expect(clientNetwork("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(clientNetwork("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(clientNetwork("203.0.113.8")).toBe("203.0.113.8");
  });

  it("fails closed if Redis cannot enforce the limit", async () => {
    const redis = { eval: vi.fn().mockRejectedValue(new Error("redis down")) } as any;
    const { res } = makeResponse();
    const next = vi.fn();
    makeRedisRateLimiter(redis, { limit: 5, windowMs: 60_000 })({ ip: "127.0.0.1", socket: {} } as any, res, next);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(res.statusCode).toBe(503);
    expect(next).not.toHaveBeenCalled();
  });
});
