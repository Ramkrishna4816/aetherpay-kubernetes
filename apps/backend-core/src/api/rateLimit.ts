import { isIPv6 } from "node:net";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import type { RedisClient } from "../redisClient.js";

const RATE_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return {count, ttl}
`;

export interface RateLimitOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly keyPrefix?: string;
  /** Defaults to the client network. */
  readonly identity?: (req: Request, res: Response) => string;
}

/** One IPv6 customer usually controls a whole /64, so count that network as a single client. */
export const clientNetwork = (address: string): string => {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address)?.[1];
  if (mapped) return mapped;
  const plain = address.split("%")[0]!;
  if (!isIPv6(plain)) return address;
  const [head = "", tail] = plain.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    groups.push(...Array<string>(Math.max(0, 8 - groups.length - rest.length)).fill("0"), ...rest);
  }
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":") + "::/64";
};

/** Redis-backed fixed-window limiter shared by all API instances. Fails closed if Redis is unavailable. */
export const makeRedisRateLimiter = (redis: RedisClient, options: RateLimitOptions): RequestHandler => {
  const limit = Math.max(1, Math.floor(options.limit));
  const windowMs = Math.max(1000, Math.floor(options.windowMs));
  const prefix = options.keyPrefix ?? "aetherpay:ratelimit";
  return (req: Request, res: Response, next: NextFunction) => {
    const identity = options.identity?.(req, res) ?? clientNetwork(req.ip || req.socket.remoteAddress || "unknown");
    const bucket = Math.floor(Date.now() / windowMs);
    const key = `${prefix}:${identity}:${bucket}`;
    void redis.eval(RATE_LIMIT_SCRIPT, 1, key, String(windowMs)).then((result: unknown) => {
      const values = Array.isArray(result) ? result : [];
      const count = Number(values[0]);
      const ttl = Math.max(0, Number(values[1]));
      res.setHeader("RateLimit-Limit", String(limit));
      res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - count)));
      res.setHeader("RateLimit-Reset", String(Math.ceil((Date.now() + ttl) / 1000)));
      if (!Number.isFinite(count)) {
        res.status(503).json({ error: "rate_limit_unavailable", code: "rate_limit_unavailable", message: "Request protection is temporarily unavailable.", requestId: res.get("X-Request-Id") });
        return;
      }
      if (count > limit) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(ttl / 1000))));
        res.status(429).json({ error: "rate_limit_exceeded", code: "rate_limit_exceeded", message: "Too many requests. Please retry later.", requestId: res.get("X-Request-Id") });
        return;
      }
      next();
    }).catch(() => {
      res.status(503).json({ error: "rate_limit_unavailable", code: "rate_limit_unavailable", message: "Request protection is temporarily unavailable.", requestId: res.get("X-Request-Id") });
    });
  };
};
