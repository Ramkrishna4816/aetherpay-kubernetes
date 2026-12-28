import { describe, it, expect, beforeEach } from "vitest";
import { metricsSnapshot, newRequestId, redactSensitive, resetMetricsForTests, recordGatewayRetry } from "../src/observability.js";

describe("Observability and hardening", () => {
  beforeEach(() => resetMetricsForTests());

  it("accepts safe correlation IDs and replaces unsafe values", () => {
    expect(newRequestId("req_test_123456")).toBe("req_test_123456");
    expect(newRequestId("bad value with spaces")).toMatch(/^req_[a-f0-9-]+$/);
  });

  it("redacts payment secrets recursively", () => {
    expect(redactSensitive({ token: "tok_secret", nested: { password: "pw", amount: 5000 } })).toEqual({
      token: "[REDACTED]",
      nested: { password: "[REDACTED]", amount: 5000 },
    });
  });

  it("records gateway reliability counters", () => {
    recordGatewayRetry();
    recordGatewayRetry();
    const snapshot = metricsSnapshot();
    expect(snapshot.gatewayRetries).toBe(2);
    expect(snapshot.requests).toBe(0);
  });
});
