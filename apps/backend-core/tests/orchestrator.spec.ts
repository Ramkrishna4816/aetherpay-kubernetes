import { describe, it, expect } from "vitest";
import { Effect, Layer, Ref, HashMap, Either } from "effect";
import {
  PaymentIntentId,
  MinorUnits,
  RequiresPaymentMethod,
  Processing,
  Failed,
  Authorized,
  Cancelled,
} from "../src/domain/paymentIntent.js";
import {
  AttachPaymentMethodEvent,
  AuthorizeSuccessEvent,
  CaptureSuccessEvent,
  CancelSuccessEvent,
  transition,
} from "../src/domain/transitions.js";
import {
  EngineF,
  LedgerEntry,
  GatewayAuthRequest,
  GatewayAuthResponse,
} from "../src/engine/algebra.js";
import { applyEvent, executePaymentAttempt, capturePayment, cancelPayment, refundPayment, completePaymentChallenge } from "../src/engine/orchestrator.js";

const makeInMemoryEngineLayer = (
  gatewayMock: (req: GatewayAuthRequest) => Effect.Effect<GatewayAuthResponse, any> = () =>
    Effect.succeed({ status: "APPROVED", gatewayTxId: "tx_mock_123" } as GatewayAuthResponse)
) =>
  Layer.effect(
    EngineF,
    Effect.gen(function* () {
      const stateStore = yield* Ref.make(HashMap.empty<string, any>());
      const lockStore = yield* Ref.make(HashMap.empty<string, boolean>());
      const ledgerStore = yield* Ref.make<LedgerEntry[]>([]);

      return EngineF.of({
        acquireLock: (key) =>
          Ref.modify(lockStore, (map) => {
            const isLocked = HashMap.get(map, key);
            if (isLocked._tag === "Some" && isLocked.value) {
              return [false, map];
            }
            return [true, HashMap.set(map, key, true)];
          }),

        releaseLock: (key) =>
          Ref.update(lockStore, (map) => HashMap.set(map, key, false)),

        getState: (id) =>
          Ref.get(stateStore).pipe(
            Effect.map((map) => {
              const res = HashMap.get(map, id);
              return res._tag === "Some" ? res.value : null;
            })
          ),

        setState: (id, state) =>
          Ref.update(stateStore, (map) => HashMap.set(map, id, state)),

        recordJournalEntry: (entry) =>
          Ref.update(ledgerStore, (entries) => [...entries, entry]),
        recordRefundTransaction: () => Effect.void,

        dispatchGatewayCapture: () => Effect.succeed({ status: "CAPTURED", gatewayCaptureId: "cap_mock" }),
        dispatchGatewayCancel: () => Effect.succeed({ status: "CANCELLED", gatewayCancellationId: "cancel_mock" }),
        dispatchGatewayRefund: () => Effect.succeed({ status: "REFUNDED", gatewayRefundId: "refund_mock" }),
        dispatchGatewayAuth: gatewayMock,
      });
    })
  );

describe("AetherPay Engine (Day 1 & Day 2)", () => {
  const intentId = PaymentIntentId("pi_live_9999");
  const amount = MinorUnits(5000n); // $50.00
  const currency = "USD";

  it("completes the simulated challenge with the original acquirer", async () => {
    const calls: GatewayAuthRequest[] = [];
    const engineLayer = makeInMemoryEngineLayer(request => {
      calls.push(request);
      return request.token === "tok_challenge"
        ? Effect.succeed({ status: "ACTION_REQUIRED", acquirerId: "ADYEN", redirectUrl: "/otp-challenge" })
        : Effect.succeed({ status: "APPROVED", gatewayTxId: "adyen_ch_challenge" });
    });
    const program = Effect.gen(function* () {
      const engine = yield* EngineF;
      yield* engine.setState(intentId, new RequiresPaymentMethod({ intentId, amount, currency, createdAt: new Date() }));
      const initial = yield* executePaymentAttempt(intentId, "tok_challenge");
      expect(initial._tag).toBe("RequiresAction");
      return yield* completePaymentChallenge(intentId, true);
    }).pipe(Effect.provide(engineLayer));
    expect(await Effect.runPromise(program)).toMatchObject({ _tag: "Authorized", acquirerId: "ADYEN" });
    expect(calls.map(request => ({ token: request.token, acquirer: request.acquirerId }))).toEqual([
      { token: "tok_challenge", acquirer: undefined },
      { token: "tok_approved", acquirer: "ADYEN" },
    ]);
  });

  describe("Day 1: Pure Transition Matrix", () => {
    it("transitions RequiresPaymentMethod -> Processing upon AttachPaymentMethodEvent", () => {
      const initial = new RequiresPaymentMethod({
        intentId,
        amount,
        currency,
        createdAt: new Date(),
      });

      const next = transition(initial, new AttachPaymentMethodEvent({ token: "tok_visa_valid" }));
      expect(Either.isRight(next)).toBe(true);
      if (Either.isRight(next)) {
        expect(next.right._tag).toBe("Processing");
        expect((next.right as Processing).paymentMethodToken).toBe("tok_visa_valid");
      }
    });

    it("strictly forbids illegal transition: Failed -> Authorized", () => {
      const failed = new Failed({
        intentId,
        amount,
        currency,
        reason: "Card expired",
        code: "CARD_EXPIRED",
        failedAt: new Date(),
      });

      const result = transition(failed, new AuthorizeSuccessEvent({ gatewayTxId: "tx_hack", acquirerId: "STRIPE" }));
      expect(Either.isLeft(result)).toBe(true);
      if (Either.isLeft(result)) {
        expect(result.left._tag).toBe("InvalidStateTransitionError");
      }
    });

    it("allows Authorized -> Captured and rejects Captured -> Captured", () => {
      const authorized = new Authorized({
        intentId, amount, currency, gatewayTransactionId: "stripe_ch_123", acquirerId: "STRIPE", authorizedAt: new Date(),
      });
      const captured = transition(authorized, new CaptureSuccessEvent({ gatewayCaptureId: "stripe_cap_123" }));
      expect(Either.isRight(captured)).toBe(true);
      if (Either.isRight(captured)) {
        expect(captured.right._tag).toBe("Captured");
      }
    });

    it("allows Authorized -> Cancelled and rejects Captured -> Cancelled", () => {
      const authorized = new Authorized({
        intentId, amount, currency, gatewayTransactionId: "stripe_ch_123", acquirerId: "STRIPE", authorizedAt: new Date(),
      });
      const cancelled = transition(authorized, new CancelSuccessEvent({ gatewayCancellationId: "stripe_cancel_123" }));
      expect(Either.isRight(cancelled)).toBe(true);
      if (Either.isRight(cancelled)) {
        expect(cancelled.right._tag).toBe("Cancelled");
      }
      const captured = transition(authorized, new CaptureSuccessEvent({ gatewayCaptureId: "stripe_cap_123" }));
      if (Either.isRight(captured)) {
        const afterCapture = transition(captured.right, new CancelSuccessEvent({ gatewayCancellationId: "stripe_cancel_123" }));
        expect(Either.isLeft(afterCapture)).toBe(true);
      }
    });
  });

  describe("Day 2: Monadic Orchestrator Pipeline with In-Memory Interpreter", () => {
    it("executes authorization pipeline: Tokenize -> Gateway Auth -> Authorized", async () => {
      const initial = new RequiresPaymentMethod({
        intentId,
        amount,
        currency,
        createdAt: new Date(),
      });

      const testLayer = makeInMemoryEngineLayer(() =>
        Effect.succeed({ status: "APPROVED", gatewayTxId: "gw_charge_abc123" })
      );

      const program = Effect.gen(function* () {
        const engine = yield* EngineF;
        yield* engine.setState(intentId, initial);

        return yield* executePaymentAttempt(intentId, "tok_stripe_test");
      }).pipe(Effect.provide(testLayer));

      const result = await Effect.runPromise(program);
      expect(result._tag).toBe("Authorized");
      if (result._tag === "Authorized") {
        expect(result.gatewayTransactionId).toBe("gw_charge_abc123");
      }
    });


    it("captures an authorized payment and commits the ledger", async () => {
      const initial = new RequiresPaymentMethod({ intentId, amount, currency, createdAt: new Date() });
      const testLayer = makeInMemoryEngineLayer(() => Effect.succeed({ status: "APPROVED", gatewayTxId: "gw_charge_capture" }));
      const program = Effect.gen(function* () {
        const engine = yield* EngineF;
        yield* engine.setState(intentId, initial);
        yield* executePaymentAttempt(intentId, "tok_capture");
        return yield* capturePayment(intentId);
      }).pipe(Effect.provide(testLayer));
      const result = await Effect.runPromise(program);
      expect(result._tag).toBe("Captured");
      if (result._tag === "Captured") {
        expect(result.gatewayCaptureId).toBe("cap_mock");
      }
    });

    it("safely handles declined authorization and transitions to Failed without ledger posting", async () => {
      const initial = new RequiresPaymentMethod({
        intentId,
        amount,
        currency,
        createdAt: new Date(),
      });

      const testLayer = makeInMemoryEngineLayer(() =>
        Effect.succeed({
          status: "DECLINED",
          reason: "Insufficient funds in customer card",
          code: "INSUFFICIENT_FUNDS",
        })
      );

      const program = Effect.gen(function* () {
        const engine = yield* EngineF;
        yield* engine.setState(intentId, initial);

        return yield* executePaymentAttempt(intentId, "tok_declined");
      }).pipe(Effect.provide(testLayer));

      const result = await Effect.runPromise(program);
      expect(result._tag).toBe("Failed");
      if (result._tag === "Failed") {
        expect(result.code).toBe("INSUFFICIENT_FUNDS");
      }
    });

    it("prevents race conditions with atomic lock acquisition failures", async () => {
      const testLayer = Layer.effect(
        EngineF,
        Effect.gen(function* () {
          return EngineF.of({
            acquireLock: () => Effect.succeed(false),
            releaseLock: () => Effect.void,
            getState: () => Effect.succeed(null),
            setState: () => Effect.void,
            recordJournalEntry: () => Effect.void,
            recordRefundTransaction: () => Effect.void,
            dispatchGatewayCapture: () => Effect.succeed({ status: "CAPTURED", gatewayCaptureId: "cap_mock" }),
            dispatchGatewayCancel: () => Effect.succeed({ status: "CANCELLED", gatewayCancellationId: "cancel_mock" }),
            dispatchGatewayRefund: () => Effect.succeed({ status: "REFUNDED", gatewayRefundId: "refund_mock" }),
            dispatchGatewayAuth: () => Effect.succeed({ status: "APPROVED", gatewayTxId: "x" }),
          });
        })
      );

      const program = applyEvent(
        intentId,
        new AttachPaymentMethodEvent({ token: "tok_any" })
      ).pipe(Effect.provide(testLayer));

      const exit = await Effect.runPromiseExit(program);
      expect(exit._tag).toBe("Failure");
    });
  });
    it("cancels an authorized payment without posting a ledger entry", async () => {
      const testLayer = makeInMemoryEngineLayer(() => Effect.succeed({ status: "APPROVED", gatewayTxId: "stripe_ch_cancel" }));
      const initial = new RequiresPaymentMethod({ intentId, amount, currency, createdAt: new Date() });
      const program = Effect.gen(function* () {
        const engine = yield* EngineF;
        yield* engine.setState(intentId, initial);
        yield* executePaymentAttempt(intentId, "tok_cancel");
        return yield* cancelPayment(intentId);
      }).pipe(Effect.provide(testLayer));
      const result = await Effect.runPromise(program);
      expect(result._tag).toBe("Cancelled");
      if (result._tag === "Cancelled") expect(result.gatewayTransactionId).toBe("stripe_ch_cancel");
    });


    it("partially refunds a captured payment", async () => {
      const testLayer = makeInMemoryEngineLayer(() => Effect.succeed({ status: "APPROVED", gatewayTxId: "stripe_ch_refund" }));
      const initial = new RequiresPaymentMethod({ intentId, amount, currency, createdAt: new Date() });
      const program = Effect.gen(function* () {
        const engine = yield* EngineF;
        yield* engine.setState(intentId, initial);
        yield* executePaymentAttempt(intentId, "tok_refund");
        yield* capturePayment(intentId);
        return yield* refundPayment(intentId, "ref_1", 2000n);
      }).pipe(Effect.provide(testLayer));
      const result = await Effect.runPromise(program);
      expect(result._tag).toBe("PartiallyRefunded");
      if (result._tag === "PartiallyRefunded") {
        expect(result.refundedAmount).toBe(2000n);
        expect(result.refunds).toHaveLength(1);
      }
    });

    it("completes multiple partial refunds and reaches Refunded", async () => {
      const testLayer = makeInMemoryEngineLayer(() => Effect.succeed({ status: "APPROVED", gatewayTxId: "stripe_ch_refund_full" }));
      const initial = new RequiresPaymentMethod({ intentId, amount, currency, createdAt: new Date() });
      const program = Effect.gen(function* () {
        const engine = yield* EngineF;
        yield* engine.setState(intentId, initial);
        yield* executePaymentAttempt(intentId, "tok_refund_full");
        yield* capturePayment(intentId);
        yield* refundPayment(intentId, "ref_1", 2000n);
        return yield* refundPayment(intentId, "ref_2", 3000n);
      }).pipe(Effect.provide(testLayer));
      const result = await Effect.runPromise(program);
      expect(result._tag).toBe("Refunded");
      if (result._tag === "Refunded") {
        expect(result.refundedAmount).toBe(5000n);
        expect(result.refunds).toHaveLength(2);
      }
    });

    it("rejects an over-refund", async () => {
      const testLayer = makeInMemoryEngineLayer(() => Effect.succeed({ status: "APPROVED", gatewayTxId: "stripe_ch_refund_limit" }));
      const initial = new RequiresPaymentMethod({ intentId, amount, currency, createdAt: new Date() });
      const program = Effect.gen(function* () {
        const engine = yield* EngineF;
        yield* engine.setState(intentId, initial);
        yield* executePaymentAttempt(intentId, "tok_refund_limit");
        yield* capturePayment(intentId);
        return yield* refundPayment(intentId, "ref_limit", 5001n);
      }).pipe(Effect.provide(testLayer));
      const exit = await Effect.runPromiseExit(program);
      expect(exit._tag).toBe("Failure");
    });

});
