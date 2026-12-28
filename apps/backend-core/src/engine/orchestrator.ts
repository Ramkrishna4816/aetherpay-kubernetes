import { Effect } from "effect";
import { PaymentIntentId, PaymentIntentState, MinorUnits, Processing } from "../domain/paymentIntent.js";
import { AccountId } from "../ledger/types.js";
import { buildRefundTransaction, RefundLimitExceededError } from "../ledger/refund.js";
import {
  IntentEvent,
  transition,
  InvalidStateTransitionError,
  AttachPaymentMethodEvent,
  AuthorizeSuccessEvent,
  ActionRequiredEvent,
  ActionCompletedEvent,
  CaptureSuccessEvent,
  CancelSuccessEvent,
  PaymentFailedEvent,
  RefundSuccessEvent,
} from "../domain/transitions.js";
import {
  EngineF,
  LockAcquisitionError,
  IntentNotFoundError,
  GatewayError,
  LedgerPostingError,
  EnginePersistenceError,
  LedgerEntry,
  GatewayRefundRequest,
} from "./algebra.js";

export const applyEvent = (
  intentId: PaymentIntentId,
  event: IntentEvent
): Effect.Effect<
  PaymentIntentState,
  InvalidStateTransitionError
    | LockAcquisitionError
    | IntentNotFoundError
    | EnginePersistenceError,
  EngineF
> =>
  Effect.gen(function* () {
    const engine = yield* EngineF;
    const lockKey = `lock:intent:${intentId}`;

    const acquired = yield* engine.acquireLock(lockKey, 5000);
    if (!acquired) {
      return yield* Effect.fail(
        new LockAcquisitionError({
          key: lockKey,
          message: `Concurrent modification blocked for intent ${intentId}`,
        })
      );
    }

    return yield* Effect.gen(function* () {
      const currentState = yield* engine.getState(intentId);
      if (!currentState) {
        return yield* Effect.fail(new IntentNotFoundError({ intentId }));
      }

      const nextState = yield* transition(currentState, event);
      yield* engine.setState(intentId, nextState);
      return nextState;
    }).pipe(
      Effect.ensuring(engine.releaseLock(lockKey))
    );
  });

const routeResultFromGatewayId = (gatewayTxId: string): string => {
  const prefix = gatewayTxId.split("_")[0]?.toUpperCase();
  return prefix || "UNKNOWN";
};

const finishAuthorization = (state: Processing, token: string) => Effect.gen(function* () {
  const engine = yield* EngineF;
  const gatewayResult = yield* engine.dispatchGatewayAuth({
    intentId: state.intentId,
    token,
    amount: state.amount,
    currency: state.currency,
    ...(state.actionAcquirerId === undefined ? {} : { acquirerId: state.actionAcquirerId }),
  });

  if (gatewayResult.status === "APPROVED") {
    return yield* applyEvent(state.intentId, new AuthorizeSuccessEvent({
      gatewayTxId: gatewayResult.gatewayTxId,
      acquirerId: routeResultFromGatewayId(gatewayResult.gatewayTxId),
    }));
  }
  if (gatewayResult.status === "ACTION_REQUIRED") {
    return yield* applyEvent(state.intentId, new ActionRequiredEvent({
      redirectUrl: gatewayResult.redirectUrl,
      ...(gatewayResult.acquirerId === undefined ? {} : { acquirerId: gatewayResult.acquirerId }),
    }));
  }
  return yield* applyEvent(state.intentId, new PaymentFailedEvent({
    reason: gatewayResult.reason,
    code: gatewayResult.code,
  }));
});

export const executePaymentAttempt = (
  intentId: PaymentIntentId,
  paymentMethodToken: string,
  recoverPending = false,
): Effect.Effect<
  PaymentIntentState,
  | InvalidStateTransitionError
  | LockAcquisitionError
  | IntentNotFoundError
  | GatewayError
  | LedgerPostingError
  | EnginePersistenceError,
  EngineF
> =>
  Effect.gen(function* () {
    const engine = yield* EngineF;
    if (recoverPending) {
      const current = yield* engine.getState(intentId);
      if (current?._tag === "Processing" && current.attemptCount === 1 && current.paymentMethodToken === paymentMethodToken) {
        return yield* finishAuthorization(current, paymentMethodToken);
      }
    }
    const processing = yield* applyEvent(intentId, new AttachPaymentMethodEvent({ token: paymentMethodToken }));
    return processing._tag === "Processing" ? yield* finishAuthorization(processing, paymentMethodToken) : processing;
  });

export const completePaymentChallenge = (intentId: PaymentIntentId, approved: boolean) => Effect.gen(function* () {
  const engine = yield* EngineF;
  const current = yield* engine.getState(intentId);
  const processing = current?._tag === "Processing" && current.attemptCount > 1
    ? current
    : yield* applyEvent(intentId, new ActionCompletedEvent());
  return processing._tag === "Processing"
    ? yield* finishAuthorization(processing, approved ? "tok_approved" : "tok_declined")
    : processing;
});

export const capturePayment = (
  intentId: PaymentIntentId
): Effect.Effect<PaymentIntentState, InvalidStateTransitionError | LockAcquisitionError | IntentNotFoundError | GatewayError | LedgerPostingError | EnginePersistenceError, EngineF> =>
  Effect.gen(function* () {
    const engine = yield* EngineF;
    const lockKey = `lock:intent:${intentId}`;
    const acquired = yield* engine.acquireLock(lockKey, 5000);
    if (!acquired) {
      return yield* Effect.fail(new LockAcquisitionError({
        key: lockKey,
        message: `Concurrent modification blocked for intent ${intentId}`,
      }));
    }

    return yield* Effect.gen(function* () {
      const currentState = yield* engine.getState(intentId);
      if (!currentState) return yield* Effect.fail(new IntentNotFoundError({ intentId }));
      if (currentState._tag !== "Authorized") {
        return yield* Effect.fail(new InvalidStateTransitionError({
          fromState: currentState._tag,
          event: "CaptureSuccessEvent",
          message: `Illegal transition: Cannot capture from '${currentState._tag}'`,
        }));
      }

      const capture = yield* engine.dispatchGatewayCapture({
        intentId,
        gatewayTransactionId: currentState.gatewayTransactionId,
        amount: currentState.amount,
        currency: currentState.currency,
      });

      const journalEntry: LedgerEntry = {
        id: `capture_${intentId}`,
        intentId,
        debitAccount: "Assets:GatewayEscrow",
        creditAccount: "Liabilities:MerchantPayable",
        amount: currentState.amount,
        currency: currentState.currency,
        feeAccount: "Revenue:PlatformFees",
        feeAmount: MinorUnits((currentState.amount * 3n) / 100n),
        timestamp: new Date(),
      };
      yield* engine.recordJournalEntry(journalEntry);

      const nextState = yield* transition(currentState, new CaptureSuccessEvent({ gatewayCaptureId: capture.gatewayCaptureId }));
      yield* engine.setState(intentId, nextState);
      return nextState;
    }).pipe(Effect.ensuring(engine.releaseLock(lockKey)));
  });


export const cancelPayment = (
  intentId: PaymentIntentId
): Effect.Effect<PaymentIntentState, InvalidStateTransitionError | LockAcquisitionError | IntentNotFoundError | GatewayError | EnginePersistenceError, EngineF> =>
  Effect.gen(function* () {
    const engine = yield* EngineF;
    const lockKey = `lock:intent:${intentId}`;
    const acquired = yield* engine.acquireLock(lockKey, 5000);
    if (!acquired) {
      return yield* Effect.fail(new LockAcquisitionError({
        key: lockKey,
        message: `Concurrent modification blocked for intent ${intentId}`,
      }));
    }

    return yield* Effect.gen(function* () {
      const currentState = yield* engine.getState(intentId);
      if (!currentState) return yield* Effect.fail(new IntentNotFoundError({ intentId }));
      if (currentState._tag !== "Authorized") {
        return yield* Effect.fail(new InvalidStateTransitionError({
          fromState: currentState._tag,
          event: "CancelSuccessEvent",
          message: `Illegal transition: Cannot cancel from '${currentState._tag}'`,
        }));
      }

      const cancellation = yield* engine.dispatchGatewayCancel({
        intentId,
        gatewayTransactionId: currentState.gatewayTransactionId,
        amount: currentState.amount,
        currency: currentState.currency,
      });

      const nextState = yield* transition(currentState, new CancelSuccessEvent({ gatewayCancellationId: cancellation.gatewayCancellationId }));
      yield* engine.setState(intentId, nextState);
      return nextState;
    }).pipe(Effect.ensuring(engine.releaseLock(lockKey)));
  });


export const refundPayment = (
  intentId: PaymentIntentId,
  refundId: string,
  requestedAmount: bigint | null
): Effect.Effect<
  PaymentIntentState,
  InvalidStateTransitionError | LockAcquisitionError | IntentNotFoundError | GatewayError | LedgerPostingError | EnginePersistenceError | RefundLimitExceededError,
  EngineF
> =>
  Effect.gen(function* () {
    const engine = yield* EngineF;
    const lockKey = `lock:intent:${intentId}`;
    const acquired = yield* engine.acquireLock(lockKey, 5000);
    if (!acquired) {
      return yield* Effect.fail(new LockAcquisitionError({
        key: lockKey,
        message: `Concurrent modification blocked for intent ${intentId}`,
      }));
    }

    return yield* Effect.gen(function* () {
      const currentState = yield* engine.getState(intentId);
      if (!currentState) return yield* Effect.fail(new IntentNotFoundError({ intentId }));

      if (currentState._tag !== "Captured" && currentState._tag !== "PartiallyRefunded") {
        return yield* Effect.fail(new InvalidStateTransitionError({
          fromState: currentState._tag,
          event: "RefundSuccessEvent",
          message: `Illegal transition: Cannot refund from '${currentState._tag}'`,
        }));
      }

      const alreadyRefunded = currentState._tag === "PartiallyRefunded" ? currentState.refundedAmount : 0n;
      const available = currentState.amount - alreadyRefunded;
      const refundAmount = requestedAmount ?? available;

      if (refundAmount <= 0n || refundAmount > available) {
        return yield* Effect.fail(new RefundLimitExceededError(refundAmount, available));
      }

      const gatewayRefund = yield* engine.dispatchGatewayRefund({
        intentId,
        gatewayTransactionId: currentState.gatewayTransactionId,
        amount: MinorUnits(refundAmount),
        currency: currentState.currency,
      });

      const journal = buildRefundTransaction({
        refundId: `refund_${refundId}`,
        originalTransactionId: currentState.gatewayCaptureId,
        intentId,
        refundAmount,
        originalGrossAmount: currentState.amount,
        totalPreviouslyRefunded: alreadyRefunded,
        gatewayEscrowAccount: AccountId("Assets:GatewayEscrow"),
        merchantSettlementAccount: AccountId("Liabilities:MerchantPayable"),
        platformFeeAccount: AccountId("Revenue:PlatformFees"),
        reversePlatformFee: true,
      });

      if (journal._tag === "Left") {
        return yield* Effect.fail(new LedgerPostingError({
          message: `Refund ledger validation failed: ${journal.left._tag}`,
        }));
      }

      yield* engine.recordRefundTransaction(journal.right);

      const refundedAt = new Date();
      return yield* transition(currentState, new RefundSuccessEvent({
        refundId,
        gatewayRefundId: gatewayRefund.gatewayRefundId,
        refundAmount,
        refundedAmount: alreadyRefunded + refundAmount,
        refundedAt,
      }));
    }).pipe(Effect.tap((nextState) => engine.setState(intentId, nextState)), Effect.ensuring(engine.releaseLock(lockKey)));
  });
