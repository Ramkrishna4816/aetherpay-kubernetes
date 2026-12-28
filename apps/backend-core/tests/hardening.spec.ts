import { describe, it, expect } from "vitest";
import { parseMinorAmount } from "../src/api/validation.js";
import { buildRefundTransaction } from "../src/ledger/refund.js";
import { AccountId } from "../src/ledger/types.js";
import { PaymentIntentId } from "../src/domain/paymentIntent.js";
import { signWebhookPayload, verifyWebhookSignature } from "../src/webhook/signer.js";

describe("Request and accounting regressions", () => {
  it.each([true, false, null, [], [123], {}, "0x10", "1e3", "1.2", "", " 10", 1.2, Number.MAX_SAFE_INTEGER + 1, "100000000000000000000"])("rejects ambiguous or out-of-range amount %j", value => {
    expect(() => parseMinorAmount(value)).toThrow();
  });
  it("preserves exact 20-digit amounts", () => expect(parseMinorAmount("99999999999999999999")).toBe(99999999999999999999n));
  it("fully reverses fees across arbitrarily split refunds, including one-unit refunds", () => {
    let refunded = 0n, fees = 0n, merchant = 0n;
    for (let i = 0; i < 100; i++) {
      const result = buildRefundTransaction({ refundId: `r${i}`, originalTransactionId: "c1", intentId: PaymentIntentId("p1"), refundAmount: 1n, originalGrossAmount: 100n, totalPreviouslyRefunded: refunded, gatewayEscrowAccount: AccountId("escrow"), merchantSettlementAccount: AccountId("merchant"), platformFeeAccount: AccountId("fee") });
      expect(result._tag).toBe("Right");
      if (result._tag === "Left") throw result.left;
      fees += result.right.postings.find(p => p.accountId === "fee")?.amount ?? 0n;
      merchant += result.right.postings.find(p => p.accountId === "merchant")?.amount ?? 0n;
      refunded++;
    }
    expect(fees).toBe(3n); expect(merchant).toBe(97n);
  });
  it("rejects non-finite signed timestamps and malformed hex signatures", () => {
    const payload = { id: "event" };
    const signed = signWebhookPayload(payload, "secret", NaN);
    expect(verifyWebhookSignature({ payload, secret: "secret", signatureHeader: signed.header })).toBe(false);
    const valid = signWebhookPayload(payload, "secret");
    expect(verifyWebhookSignature({ payload, secret: "secret", signatureHeader: `${valid.header}garbage` })).toBe(false);
  });
});
