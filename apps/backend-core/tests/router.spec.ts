import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { makeCircuitBreakerLive } from "../src/gateway/circuitBreaker.js";
import {
  executeWithSmartFailover,
  resolveAcquirerPriority,
  AcquirerAdapter,
  AcquirerId,
} from "../src/gateway/router.js";
import { GatewayError } from "../src/engine/algebra.js";
import { PaymentIntentId, MinorUnits } from "../src/domain/paymentIntent.js";

describe("Day 10: Multi-Acquirer Smart Routing & Failover", () => {
  const baseReq = {
    intentId: PaymentIntentId("pi_route_001"),
    amount: MinorUnits(5000n),
    currency: "USD",
    token: "tok_visa_valid",
  };

  const createMockAdapter = (
    id: AcquirerId,
    behavior: "SUCCESS" | "TIMEOUT" | "DECLINE"
  ): AcquirerAdapter => ({
    id,
    feeBps: 290,
    execute: () => {
      if (behavior === "TIMEOUT") {
        return Effect.fail(new GatewayError({ message: `${id} gateway timed out (504)`, code: "TIMEOUT" }));
      }
      if (behavior === "DECLINE") {
        return Effect.succeed({ status: "DECLINED", reason: "Insufficient Funds", code: "INSUFFICIENT_FUNDS" });
      }
      return Effect.succeed({ status: "APPROVED", gatewayTxId: `${id.toLowerCase()}_tx_${Date.now()}` });
    },
  });

  it("prioritizes Adyen for EUR transactions and Checkout.com for Amex", () => {
    expect(resolveAcquirerPriority({ currency: "EUR" })[0]).toBe("ADYEN");
    expect(resolveAcquirerPriority({ cardBrand: "AMEX", currency: "USD" })[0]).toBe("CHECKOUT");
    expect(resolveAcquirerPriority({ cardBrand: "VISA", currency: "USD" })[0]).toBe("STRIPE");
  });

  it("settles on primary acquirer without invoking fallbacks when healthy", async () => {
    const adapters = {
      STRIPE: createMockAdapter("STRIPE", "SUCCESS"),
      ADYEN: createMockAdapter("ADYEN", "SUCCESS"),
      CHECKOUT: createMockAdapter("CHECKOUT", "SUCCESS"),
    };

    const program = executeWithSmartFailover(baseReq, { currency: "USD", cardBrand: "VISA" }, adapters);
    const result = await Effect.runPromise(program);

    expect(result.finalAcquirer).toBe("STRIPE");
    expect(result.response.status).toBe("APPROVED");
    expect(result.auditTrail).toHaveLength(1);
  });

  it("automatically fails over to Adyen when primary (Stripe) encounters an infrastructure timeout", async () => {
    const adapters = {
      STRIPE: createMockAdapter("STRIPE", "TIMEOUT"), // Primary down
      ADYEN: createMockAdapter("ADYEN", "SUCCESS"),   // Fallback healthy
      CHECKOUT: createMockAdapter("CHECKOUT", "SUCCESS"),
    };

    const program = executeWithSmartFailover(baseReq, { currency: "USD", cardBrand: "VISA" }, adapters);
    const result = await Effect.runPromise(program);

    expect(result.finalAcquirer).toBe("ADYEN");
    expect(result.response.status).toBe("APPROVED");
    expect(result.auditTrail).toHaveLength(2);
    expect(result.auditTrail[0].error).toContain("STRIPE gateway timed out");
  });

  it("halts failover immediately on terminal business decline to prevent redundant fees", async () => {
    const adapters = {
      STRIPE: createMockAdapter("STRIPE", "DECLINE"), // Insufficient funds
      ADYEN: createMockAdapter("ADYEN", "SUCCESS"),
      CHECKOUT: createMockAdapter("CHECKOUT", "SUCCESS"),
    };

    const program = executeWithSmartFailover(baseReq, { currency: "USD", cardBrand: "VISA" }, adapters);
    const result = await Effect.runPromise(program);

    expect(result.finalAcquirer).toBe("STRIPE");
    expect(result.response.status).toBe("DECLINED");
    // Does NOT hit Adyen or Checkout
    expect(result.auditTrail).toHaveLength(1);
  });

  it("returns AllAcquirersExhaustedError when every acquirer in the cascade chain fails", async () => {
    const adapters = {
      STRIPE: createMockAdapter("STRIPE", "TIMEOUT"),
      ADYEN: createMockAdapter("ADYEN", "TIMEOUT"),
      CHECKOUT: createMockAdapter("CHECKOUT", "TIMEOUT"),
    };

    const program = executeWithSmartFailover(baseReq, { currency: "USD", cardBrand: "VISA" }, adapters);
    const exit = await Effect.runPromiseExit(program);

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      // @ts-ignore
      expect(exit.cause.error._tag).toBe("AllAcquirersExhaustedError");
      // @ts-ignore
      expect(exit.cause.error.attempts).toHaveLength(3);
    }
  });
});

describe("Sprint 3.1: Gateway Reliability", () => {
  const reliabilityReq = {
    intentId: PaymentIntentId("pi_reliability_001"),
    amount: MinorUnits(5000n),
    currency: "USD",
    token: "tok_reliability",
  };

  it("retries transient gateway failures before failing over", async () => {
    let calls = 0;
    const adapters = {
      STRIPE: { id: "STRIPE", feeBps: 290, execute: () => {
        calls += 1;
        return calls < 3
          ? Effect.fail(new GatewayError({ code: "TIMEOUT", message: "temporary timeout" }))
          : Effect.succeed({ status: "APPROVED", gatewayTxId: "stripe_tx_retry" });
      } },
      ADYEN: { id: "ADYEN", feeBps: 280, execute: () => Effect.succeed({ status: "APPROVED", gatewayTxId: "adyen_tx_unused" }) },
      CHECKOUT: { id: "CHECKOUT", feeBps: 270, execute: () => Effect.succeed({ status: "APPROVED", gatewayTxId: "checkout_tx_unused" }) },
    };

    const circuitBreaker = await Effect.runPromise(makeCircuitBreakerLive());
    const result = await Effect.runPromise(
      executeWithSmartFailover(reliabilityReq, {}, adapters, circuitBreaker)
    );

    expect(result.finalAcquirer).toBe("STRIPE");
    expect(result.response.status).toBe("APPROVED");
    expect(calls).toBe(3);
  });

  it("opens a circuit after repeated upstream failures and skips that acquirer", async () => {
    const circuitBreaker = await Effect.runPromise(
      makeCircuitBreakerLive({ failureThreshold: 2, cooldownMs: 60_000, recoveryThreshold: 1 })
    );
    let stripeCalls = 0;
    const failing = () => {
      stripeCalls += 1;
      return Effect.fail(new GatewayError({ code: "TIMEOUT", message: "stripe unavailable" }));
    };
    const adapters = {
      STRIPE: { id: "STRIPE", feeBps: 290, execute: failing },
      ADYEN: { id: "ADYEN", feeBps: 280, execute: () => Effect.fail(new GatewayError({ code: "TIMEOUT", message: "adyen unavailable" })) },
      CHECKOUT: { id: "CHECKOUT", feeBps: 270, execute: () => Effect.succeed({ status: "APPROVED", gatewayTxId: "checkout_tx_ok" }) },
    };

    await Effect.runPromise(executeWithSmartFailover(reliabilityReq, {}, adapters, circuitBreaker));
    await Effect.runPromise(executeWithSmartFailover(reliabilityReq, {}, adapters, circuitBreaker));

    const result = await Effect.runPromise(
      executeWithSmartFailover(reliabilityReq, {}, adapters, circuitBreaker)
    );

    expect(result.finalAcquirer).toBe("CHECKOUT");
    expect(result.auditTrail[0]).toMatchObject({ acquirer: "STRIPE", error: "circuit_open" });
    expect(stripeCalls).toBe(6);
  });
});
