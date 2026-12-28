import { describe, expect, it } from "vitest";
import { buildPaymentEvent, eventTypeForState } from "../src/events.js";
import { Authorized, Captured, Cancelled, PartiallyRefunded, Refunded, Failed, RequiresPaymentMethod, MinorUnits } from "../src/domain/paymentIntent.js";

const base = { intentId: "pi_evt_test" as any, amount: MinorUnits(10000n), currency: "USD" as const };

describe("Sprint 3.2 payment lifecycle events", () => {
  it("maps lifecycle states to stable event types", () => {
    expect(eventTypeForState(new Authorized({ ...base, gatewayTransactionId: "stripe_tx_1", acquirerId: "STRIPE", authorizedAt: new Date() }))).toBe("payment.authorized");
    expect(eventTypeForState(new Captured({ ...base, gatewayTransactionId: "stripe_tx_1", gatewayCaptureId: "stripe_cap_1", acquirerId: "STRIPE", capturedAt: new Date() }))).toBe("payment.captured");
    expect(eventTypeForState(new Cancelled({ ...base, gatewayTransactionId: "stripe_tx_1", gatewayCancellationId: "stripe_can_1", acquirerId: "STRIPE", cancelledAt: new Date() }))).toBe("payment.cancelled");
    expect(eventTypeForState(new Failed({ ...base, reason: "timeout", code: "TIMEOUT", failedAt: new Date() }))).toBe("payment.failed");
  });

  it("serializes bigint amounts for event payloads", () => {
    const state = new Authorized({ ...base, gatewayTransactionId: "stripe_tx_2", acquirerId: "STRIPE", authorizedAt: new Date() });
    const event = buildPaymentEvent(state);
    expect(event.id).toMatch(/^evt_/);
    expect(event.intentId).toBe("pi_evt_test");
    expect(event.data.amount).toBe("10000");
    expect(event.type).toBe("payment.authorized");
  });

  it("does not emit a lifecycle event for intermediate processing states", () => {
    const state = new RequiresPaymentMethod({ ...base, createdAt: new Date() });
    expect(eventTypeForState(state)).toBeNull();
  });

  it("uses the final refund state to distinguish partial and full refunds", () => {
    const refund = { refundId: "ref_1", gatewayRefundId: "stripe_ref_1", amount: MinorUnits(1000n), createdAt: new Date() };
    const partial = new PartiallyRefunded({ ...base, gatewayTransactionId: "stripe_tx_3", gatewayCaptureId: "stripe_cap_3", acquirerId: "STRIPE", refundedAmount: MinorUnits(1000n), refunds: [refund], refundedAt: new Date() });
    const full = new Refunded({ ...base, gatewayTransactionId: "stripe_tx_3", gatewayCaptureId: "stripe_cap_3", acquirerId: "STRIPE", refundedAmount: MinorUnits(10000n), refunds: [{ ...refund, amount: MinorUnits(10000n) }], refundedAt: new Date() });
    expect(eventTypeForState(partial)).toBe("payment.partially_refunded");
    expect(eventTypeForState(full)).toBe("payment.refunded");
  });
});
