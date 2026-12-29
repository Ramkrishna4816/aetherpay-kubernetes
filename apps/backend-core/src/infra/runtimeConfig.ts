import { parseTrustedProxies } from "../api/clientAddress.js";

type AppRole = "api" | "worker" | "all";

function readInteger(value: string | undefined, fallback: number, min: number, max: number, name: string) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

function configuredUrl(value: string | undefined, name: string, protocols: string[]) {
  try {
    const url = new URL(value ?? "");
    if (!protocols.includes(url.protocol) || !url.hostname) throw new Error("Invalid URL");
    return url;
  } catch {
    throw new Error(`${name} must be a valid ${protocols.join(" or ")} URL.`);
  }
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env) {
  const production = env.NODE_ENV === "production";
  const role = env.APP_ROLE ?? "all";
  if (role !== "api" && role !== "worker" && role !== "all") throw new Error("APP_ROLE must be api, worker, or all.");
  const origins = (env.CORS_ORIGIN ?? (production ? "" : "http://localhost:5173,http://127.0.0.1:5173"))
    .split(",").map((value) => value.trim()).filter(Boolean);
  if (production && origins.length === 0 && role !== "worker") throw new Error("CORS_ORIGIN is required.");
  for (const origin of origins) {
    const url = configuredUrl(origin, "CORS_ORIGIN", production ? ["https:"] : ["http:", "https:"]);
    if (url.origin !== origin || (production && !url.hostname.includes("."))) {
      throw new Error("CORS_ORIGIN must contain exact origins with no path, credentials, or wildcard.");
    }
    if (url.hostname.includes("*")) throw new Error("CORS_ORIGIN cannot contain wildcards.");
  }
  const encryptionKey = env.WEBHOOK_ENCRYPTION_KEY;
  if ((production || encryptionKey !== undefined) && !/^[a-fA-F0-9]{64}$/.test(encryptionKey ?? "")) {
    throw new Error("WEBHOOK_ENCRYPTION_KEY must contain 64 hexadecimal characters.");
  }
  if (production) {
    const database = configuredUrl(env.DATABASE_URL, "DATABASE_URL", ["postgres:", "postgresql:"]);
    const redis = configuredUrl(env.REDIS_URL, "REDIS_URL", ["redis:", "rediss:"]);
    if (database.password.length < 20 || !database.username || database.pathname.length < 2 ||
        redis.password.length < 20 || database.password === redis.password) {
      throw new Error("Use separate database and Redis passwords of at least 20 characters.");
    }
    if (env.WEBHOOK_DEMO_ENDPOINT) throw new Error("WEBHOOK_DEMO_ENDPOINT is only available outside production.");
  }
  const demo = env.DEMO_MODE === "true";
  const port = readInteger(env.PORT, role === "worker" ? 3001 : 3000, 1, 65535, "PORT");
  // One process can keep the receiver on its own loopback port. Separate processes have to reach it over the network.
  const privateReceiver = demo && role === "all" && !env.DEMO_RECEIVER_ORIGIN;
  const receiverPort = readInteger(env.DEMO_RECEIVER_PORT, 3002, 1024, 65535, "DEMO_RECEIVER_PORT");
  if (privateReceiver && receiverPort === port) throw new Error("DEMO_RECEIVER_PORT must differ from PORT.");
  const receiverOrigin = env.DEMO_RECEIVER_ORIGIN || `http://127.0.0.1:${privateReceiver ? receiverPort : role === "worker" ? 3000 : port}`;
  if (demo && configuredUrl(receiverOrigin, "DEMO_RECEIVER_ORIGIN", ["http:", "https:"]).origin !== receiverOrigin) {
    throw new Error("DEMO_RECEIVER_ORIGIN must be an exact origin.");
  }
  const trustProxyHops = readInteger(env.TRUST_PROXY_HOPS, 0, 0, 1, "TRUST_PROXY_HOPS");
  const trustedProxy = env.TRUSTED_PROXIES?.trim() ? parseTrustedProxies(env.TRUSTED_PROXIES) : undefined;
  if (trustedProxy && trustProxyHops) throw new Error("Set TRUSTED_PROXIES or TRUST_PROXY_HOPS, not both.");
  const header = env.CLIENT_IP_HEADER?.trim().toLowerCase() || undefined;
  if (header !== undefined && header !== "x-real-ip") throw new Error("CLIENT_IP_HEADER supports only x-real-ip.");
  if (header && !trustedProxy) throw new Error("CLIENT_IP_HEADER requires TRUSTED_PROXIES.");
  const host = env.HOST ?? "127.0.0.1";
  if (!host || /\s/.test(host)) throw new Error("HOST must be a bind address.");
  return {
    role: role as AppRole,
    host,
    port,
    origins,
    trustProxyHops,
    clientAddress: { trustedProxy, header: header as "x-real-ip" | undefined },
    writeRateLimit: readInteger(env.API_WRITE_RATE_LIMIT, 60, 1, 10_000, "API_WRITE_RATE_LIMIT"),
    writeRateWindowMs: readInteger(env.API_WRITE_RATE_WINDOW_MS, 60_000, 1000, 3_600_000, "API_WRITE_RATE_WINDOW_MS"),
    enableChaos: env.ENABLE_CHAOS_ADMIN === "true" || !production && env.ENABLE_CHAOS_ADMIN !== "false",
    demo,
    demoDailyLimit: readInteger(env.DEMO_DAILY_LIMIT, 15, 1, 100_000, "DEMO_DAILY_LIMIT"),
    /** New sandboxes stop above this database size. Zero turns the check off. */
    demoMaxDatabaseMb: readInteger(env.DEMO_MAX_DATABASE_MB, 0, 0, 1_000_000, "DEMO_MAX_DATABASE_MB"),
    demoReceiver: !demo ? "off" as const : privateReceiver ? "private" as const : "shared" as const,
    demoReceiverPort: receiverPort,
    webhookOptions: {
      ...(demo ? { receiverOrigin } : {}),
      ...(encryptionKey ? { encryptionKey } : {}),
      ...(env.WEBHOOK_DEMO_ENDPOINT ? { demoEndpoint: env.WEBHOOK_DEMO_ENDPOINT } : {}),
    },
  };
}

export type RuntimeConfig = ReturnType<typeof loadRuntimeConfig>;
