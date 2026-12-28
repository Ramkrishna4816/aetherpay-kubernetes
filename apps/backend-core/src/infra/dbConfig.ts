export interface PostgresPoolConfig {
  readonly connectionString: string;
  readonly max: number;
  readonly idleTimeoutMillis: number;
  readonly connectionTimeoutMillis: number;
  readonly maxUses: number;
}

const positiveInt = (value: string | undefined, fallback: number): number => {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const getPostgresPoolConfig = (env: NodeJS.ProcessEnv = process.env): PostgresPoolConfig => ({
  connectionString: env.DATABASE_URL || "postgres://aether_user:aether_password@localhost:5432/aetherpay_db",
  max: positiveInt(env.PG_POOL_MAX, 20),
  idleTimeoutMillis: positiveInt(env.PG_IDLE_TIMEOUT_MS, 30_000),
  connectionTimeoutMillis: positiveInt(env.PG_CONNECTION_TIMEOUT_MS, 5_000),
  maxUses: positiveInt(env.PG_MAX_USES, 10_000),
});
