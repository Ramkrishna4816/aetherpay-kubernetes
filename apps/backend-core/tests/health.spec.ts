import { once } from "node:events";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shareCheck } from "../src/api/health.js";

const database = vi.hoisted(() => vi.fn(async () => []));
const redis = vi.hoisted(() => ({ ping: vi.fn(async () => "PONG"), eval: vi.fn(async () => [1, 60_000]) }));
vi.mock("../src/infra/clients.js", () => ({
  pgPool: {}, redisClient: redis, db: { selectFrom: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), execute: database },
}));
const { createServer } = await import("../src/api/server.js");

beforeEach(() => { vi.clearAllMocks(); });
const burst = async (app: ReturnType<typeof createServer>, path: string, count: number) => {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { return await Promise.all(Array.from({ length: count }, async () => (await fetch(url + path)).status)); }
  finally { server.closeAllConnections(); server.close(); }
};

describe("health checks under load", () => {
  it("answers liveness without touching PostgreSQL, Redis or the rate limiter", async () => {
    expect(new Set(await burst(createServer(), "/live", 100))).toEqual(new Set([200]));
    expect([database, redis.ping, redis.eval].map(mock => mock.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it("serves a flood of readiness requests from one dependency check, refusing none", async () => {
    const app = createServer();
    expect(new Set([...await burst(app, "/ready", 150), ...await burst(app, "/health", 150)])).toEqual(new Set([200]));
    expect(redis.ping).toHaveBeenCalledTimes(1);
    expect(database).toHaveBeenCalledTimes(1);
  });

  it("reports an outage, and recovery without delay", async () => {
    const app = createServer();
    redis.ping.mockRejectedValueOnce(new Error("offline"));
    expect((await request(app).get("/ready")).status).toBe(503);
    expect((await request(app).get("/ready")).status).toBe(200);
  });

  it("still notices a failure once the shared result expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const app = createServer();
      expect((await request(app).get("/ready")).status).toBe(200);
      redis.ping.mockRejectedValueOnce(new Error("offline"));
      vi.advanceTimersByTime(2001);
      expect((await request(app).get("/ready")).status).toBe(503);
    } finally { vi.useRealTimers(); }
  });

  it("runs at most one check at a time while dependencies hang, and recovers from a thrown check", async () => {
    let release = (_value: string) => {};
    const check = vi.fn(() => new Promise<string>(resolve => { release = resolve; }));
    const shared = shareCheck(check, { ttlMs: 1000, reusable: value => value === "ok" });
    const waiting = Array.from({ length: 50 }, shared);
    expect(check).toHaveBeenCalledTimes(1);
    release("down");
    expect(new Set(await Promise.all(waiting))).toEqual(new Set(["down"]));
    check.mockRejectedValueOnce(new Error("failed"));
    await expect(shared()).rejects.toThrow("failed");
    check.mockResolvedValueOnce("ok");
    expect(await shared()).toBe("ok");
  });
});
