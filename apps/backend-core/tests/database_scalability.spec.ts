import { describe, expect, it } from "vitest";
import { getPostgresPoolConfig } from "../src/infra/dbConfig.js";

describe("Sprint 4.1: database scalability configuration", () => {
  it("uses safe production-oriented pool defaults", () => {
    const config = getPostgresPoolConfig({});
    expect(config.max).toBe(20);
    expect(config.idleTimeoutMillis).toBe(30_000);
    expect(config.connectionTimeoutMillis).toBe(5_000);
    expect(config.maxUses).toBe(10_000);
  });

  it("accepts positive pool settings from the environment", () => {
    const config = getPostgresPoolConfig({
      DATABASE_URL: "postgres://example/db",
      PG_POOL_MAX: "32",
      PG_IDLE_TIMEOUT_MS: "45000",
      PG_CONNECTION_TIMEOUT_MS: "7000",
      PG_MAX_USES: "25000",
    });
    expect(config).toEqual({
      connectionString: "postgres://example/db",
      max: 32,
      idleTimeoutMillis: 45_000,
      connectionTimeoutMillis: 7_000,
      maxUses: 25_000,
    });
  });

  it("falls back when pool settings are invalid", () => {
    const config = getPostgresPoolConfig({
      PG_POOL_MAX: "0",
      PG_IDLE_TIMEOUT_MS: "-1",
      PG_CONNECTION_TIMEOUT_MS: "nope",
      PG_MAX_USES: "NaN",
    });
    expect(config.max).toBe(20);
    expect(config.idleTimeoutMillis).toBe(30_000);
    expect(config.connectionTimeoutMillis).toBe(5_000);
    expect(config.maxUses).toBe(10_000);
  });
});
