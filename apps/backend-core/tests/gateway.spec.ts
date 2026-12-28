import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import { executeGatewayCharge } from "../src/gateway/connector.js";
import { PaymentIntentId, MinorUnits } from "../src/domain/paymentIntent.js";

describe("Day 6: Gateway Resilience & 3D-Secure", () => {
  const baseReq = {
    intentId: PaymentIntentId("pi_gw_001"),
    amount: MinorUnits(5000n),
    currency: "USD",
    token: ""
  };

  it("handles a successful 3D-Secure challenge requirement", async () => {
    const program = executeGatewayCharge({ ...baseReq, token: "tok_3ds_required" });
    const result = await Effect.runPromise(program);
    
    expect(result.status).toBe("ACTION_REQUIRED");
    if (result.status === "ACTION_REQUIRED") {
      expect(result.redirectUrl).toContain("otp-challenge");
    }
  });

  it("safely handles a clean decline without throwing an exception", async () => {
    const program = executeGatewayCharge({ ...baseReq, token: "tok_declined" });
    const result = await Effect.runPromise(program);
    
    expect(result.status).toBe("DECLINED");
    if (result.status === "DECLINED") {
      expect(result.code).toBe("INSUFFICIENT_FUNDS");
    }
  });

  it("uses the same simulated authorization ID for the same provider operation key", async () => {
    const request = { ...baseReq, currency: "USD" as const, token: "tok_approved", operationKey: "retry-key" };
    const first = await Effect.runPromise(executeGatewayCharge(request));
    expect(first.status).toBe("APPROVED");
    expect(await Effect.runPromise(executeGatewayCharge(request))).toEqual(first);
    expect(await Effect.runPromise(executeGatewayCharge({ ...request, operationKey: "other-key" }))).not.toEqual(first);
  });

  it("eventually succeeds despite simulated network drops using exponential backoff", async () => {
    // 'tok_visa_valid' is programmed to fail twice, then succeed on the 3rd try.
    // If our retry logic works, Effect will catch the failures, wait, and finally return APPROVED.
    const program = executeGatewayCharge({ ...baseReq, token: "tok_visa_valid" });
    const result = await Effect.runPromise(program);
    
    expect(result.status).toBe("APPROVED");
  });

  it("fails gracefully if the network drops persistently (exhausts retries)", async () => {
    const program = executeGatewayCharge({ ...baseReq, token: "tok_always_fail" });
    
    // We expect the program to ultimately fail (Either.Left / Effect Failure)
    const exit = await Effect.runPromiseExit(program);
    
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      // @ts-ignore - reaching into the defect for test assertion
      expect(exit.cause.error.code).toBe("TIMEOUT");
    }
  });
});
