import { describe, expect, it } from "vitest";
import { loadRuntimeConfig } from "../src/infra/runtimeConfig.js";

const valid = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://app:database-fixture-password@postgres/aetherpay",
  REDIS_URL: "redis://:redis-fixture-password-unique@redis",
  WEBHOOK_ENCRYPTION_KEY: "ab".repeat(32),
  CORS_ORIGIN: "https://pay.example.test",
};

describe("production runtime configuration", () => {
  it("requires usable connection secrets, HTTPS allowlist and a signing encryption key", () => {
    expect(loadRuntimeConfig(valid).origins).toEqual(["https://pay.example.test"]);
    expect(() => loadRuntimeConfig({ ...valid, DATABASE_URL: undefined })).toThrow("DATABASE_URL");
    expect(() => loadRuntimeConfig({ ...valid, REDIS_URL: "redis://redis" })).toThrow("passwords");
    expect(() => loadRuntimeConfig({ ...valid, CORS_ORIGIN: "https://*.example.test" })).toThrow("wildcards");
    expect(() => loadRuntimeConfig({ ...valid, CORS_ORIGIN: "http://pay.example.test" })).toThrow("https:");
    expect(() => loadRuntimeConfig({ ...valid, WEBHOOK_ENCRYPTION_KEY: "incomplete" })).toThrow("WEBHOOK_ENCRYPTION_KEY");
  });

  it("restricts the development receiver and disables chaos mutations by default", () => {
    expect(loadRuntimeConfig(valid).enableChaos).toBe(false);
    expect(loadRuntimeConfig({ ...valid, APP_ROLE: "worker", CORS_ORIGIN: undefined }).port).toBe(3001);
    expect(() => loadRuntimeConfig({ ...valid, WEBHOOK_DEMO_ENDPOINT: "http://127.0.0.1:4001/api/webhook" })).toThrow("only available outside production");
  });
});
