import pg from "pg";
import { Kysely, PostgresDialect } from "kysely";
import { Redis } from "ioredis";
import { DatabaseSchema } from "../ledger/schema.js";
import { getPostgresPoolConfig } from "./dbConfig.js";

const { Pool } = pg;

const pgConfig = getPostgresPoolConfig();

export const pgPool = new Pool({
  connectionString: pgConfig.connectionString,
  max: pgConfig.max,
  idleTimeoutMillis: pgConfig.idleTimeoutMillis,
  connectionTimeoutMillis: pgConfig.connectionTimeoutMillis,
  maxUses: pgConfig.maxUses,
  statement_timeout: 15_000,
});
pgPool.on("error", () => console.warn(JSON.stringify({ event: "postgres_idle_connection_failed" })));

export const db = new Kysely<DatabaseSchema>({
  dialect: new PostgresDialect({
    pool: pgPool,
  }),
});

export const redisClient = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  connectTimeout: 3000,
  commandTimeout: 3000,
  retryStrategy: (times) => Math.min(times * 200, 2000),
});

// Dedicated blocking connection for Redis Streams workers. A blocking consumer
// must not inherit the request/response retry limit used by the API connection.
export const drainerRedisClient = new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
  lazyConnect: true,
  maxRetriesPerRequest: null,
  retryStrategy: (times) => (times > 5 ? null : Math.min(times * 200, 2000)),
});

// Prevent unhandled EventEmitter crashes when Redis is offline
redisClient.on("error", () => console.warn(JSON.stringify({ event: "redis_connection_failed" })));
drainerRedisClient.on("error", () => console.warn(JSON.stringify({ event: "redis_drainer_connection_failed" })));
