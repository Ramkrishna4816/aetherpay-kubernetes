import { Data, Either } from "effect";
import {
  PaymentIntentState,
  RequiresPaymentMethod,
  Processing,
  RequiresAction,
  Authorized,
  Captured,
  Cancelled,
  PartiallyRefunded,
  Refunded,
  Failed,
  MinorUnits,
} from "./paymentIntent.js";

export class AttachPaymentMethodEvent extends Data.TaggedClass("AttachPaymentMethodEvent")<{
  readonly token: string;
}> {}

export class AuthorizeSuccessEvent extends Data.TaggedClass("AuthorizeSuccessEvent")<{
  readonly gatewayTxId: string;
  readonly acquirerId: string;
}> {}

export class ActionRequiredEvent extends Data.TaggedClass("ActionRequiredEvent")<{
  readonly redirectUrl: string;
  readonly acquirerId?: string;
}> {}

export class ActionCompletedEvent extends Data.TaggedClass("ActionCompletedEvent"){}

export class CancelSuccessEvent extends Data.TaggedClass("CancelSuccessEvent")<{
  readonly gatewayCancellationId: string;
}> {}

export class CaptureSuccessEvent extends Data.TaggedClass("CaptureSuccessEvent")<{
  readonly gatewayCaptureId: string;
}> {}

export class RefundSuccessEvent extends Data.TaggedClass("RefundSuccessEvent")<{
  readonly refundId: string;
  readonly gatewayRefundId: string;
  readonly refundAmount: bigint;
  readonly refundedAmount: bigint;
  readonly refundedAt: Date;
}> {}

export class PaymentFailedEvent extends Data.TaggedClass("PaymentFailedEvent")<{
  readonly reason: string;
  readonly code: string;
}> {}

export type IntentEvent =
  | AttachPaymentMethodEvent
  | AuthorizeSuccessEvent
  | ActionRequiredEvent
  | ActionCompletedEvent
  | CaptureSuccessEvent
  | CancelSuccessEvent
  | RefundSuccessEvent
  | PaymentFailedEvent;

export class InvalidStateTransitionError extends Data.TaggedError("InvalidStateTransitionError")<{
  readonly fromState: string;
  readonly event: string;
  readonly message: string;
}> {}

export const transition = (
  state: PaymentIntentState,
  event: IntentEvent,
  now: Date = new Date()
): Either.Either<PaymentIntentState, InvalidStateTransitionError> => {
  switch (state._tag) {
    case "RequiresPaymentMethod": {
      if (event._tag === "AttachPaymentMethodEvent") {
        return Either.right(
          new Processing({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            paymentMethodToken: event.token,
            attemptCount: 1,
            startedAt: now,
          })
        );
      }
      break;
    }

    case "Processing": {
      if (event._tag === "AuthorizeSuccessEvent") {
        return Either.right(
          new Authorized({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            gatewayTransactionId: event.gatewayTxId,
            acquirerId: event.acquirerId,
            authorizedAt: now,
          })
        );
      }
      if (event._tag === "ActionRequiredEvent") {
        return Either.right(
          new RequiresAction({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            paymentMethodToken: state.paymentMethodToken,
            redirectUrl: event.redirectUrl,
            attemptCount: state.attemptCount,
            ...(event.acquirerId === undefined ? {} : { actionAcquirerId: event.acquirerId }),
          })
        );
      }
      if (event._tag === "PaymentFailedEvent") {
        return Either.right(
          new Failed({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            reason: event.reason,
            code: event.code,
            failedAt: now,
          })
        );
      }
      break;
    }

    case "RequiresAction": {
      if (event._tag === "ActionCompletedEvent") {
        return Either.right(
          new Processing({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            paymentMethodToken: state.paymentMethodToken,
            attemptCount: state.attemptCount + 1,
            startedAt: now,
            ...(state.actionAcquirerId === undefined ? {} : { actionAcquirerId: state.actionAcquirerId }),
          })
        );
      }
      if (event._tag === "PaymentFailedEvent") {
        return Either.right(
          new Failed({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            reason: event.reason,
            code: event.code,
            failedAt: now,
          })
        );
      }
      break;
    }

    case "Authorized": {
      if (event._tag === "CancelSuccessEvent") {
        return Either.right(
          new Cancelled({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            gatewayTransactionId: state.gatewayTransactionId,
            gatewayCancellationId: event.gatewayCancellationId,
            acquirerId: state.acquirerId,
            cancelledAt: now,
          })
        );
      }
      if (event._tag === "CaptureSuccessEvent") {
        return Either.right(
          new Captured({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            gatewayTransactionId: state.gatewayTransactionId,
            gatewayCaptureId: event.gatewayCaptureId,
            acquirerId: state.acquirerId,
            capturedAt: now,
          })
        );
      }
      break;
    }

    case "Captured": {
      if (event._tag === "RefundSuccessEvent") {
        if (event.refundedAmount >= state.amount) {
          return Either.right(
            new Refunded({
              intentId: state.intentId,
              amount: state.amount,
              currency: state.currency,
              gatewayTransactionId: state.gatewayTransactionId,
              gatewayCaptureId: state.gatewayCaptureId,
              acquirerId: state.acquirerId,
              refundedAmount: MinorUnits(event.refundedAmount),
              refunds: [{ refundId: event.refundId, gatewayRefundId: event.gatewayRefundId, amount: MinorUnits(event.refundAmount), createdAt: event.refundedAt }],
              refundedAt: event.refundedAt,
            })
          );
        }
        return Either.right(
          new PartiallyRefunded({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            gatewayTransactionId: state.gatewayTransactionId,
            gatewayCaptureId: state.gatewayCaptureId,
            acquirerId: state.acquirerId,
            refundedAmount: MinorUnits(event.refundedAmount),
            refunds: [{ refundId: event.refundId, gatewayRefundId: event.gatewayRefundId, amount: MinorUnits(event.refundAmount), createdAt: event.refundedAt }],
            refundedAt: event.refundedAt,
          })
        );
      }
      break;
    }

    case "PartiallyRefunded": {
      if (event._tag === "RefundSuccessEvent") {
        const refunds = [...state.refunds, { refundId: event.refundId, gatewayRefundId: event.gatewayRefundId, amount: MinorUnits(event.refundAmount), createdAt: event.refundedAt }];
        if (event.refundedAmount >= state.amount) {
          return Either.right(new Refunded({
            intentId: state.intentId,
            amount: state.amount,
            currency: state.currency,
            gatewayTransactionId: state.gatewayTransactionId,
            gatewayCaptureId: state.gatewayCaptureId,
            acquirerId: state.acquirerId,
            refundedAmount: MinorUnits(event.refundedAmount),
            refunds,
            refundedAt: event.refundedAt,
          }));
        }
        return Either.right(new PartiallyRefunded({
          intentId: state.intentId,
          amount: state.amount,
          currency: state.currency,
          gatewayTransactionId: state.gatewayTransactionId,
          gatewayCaptureId: state.gatewayCaptureId,
          acquirerId: state.acquirerId,
          refundedAmount: MinorUnits(event.refundedAmount),
          refunds,
          refundedAt: event.refundedAt,
        }));
      }
      break;
    }

    case "Refunded":
    case "Cancelled":
    case "Failed":
      break;
  }

  return Either.left(
    new InvalidStateTransitionError({
      fromState: state._tag,
      event: event._tag,
      message: `Illegal transition: Cannot transition from '${state._tag}' via '${event._tag}'`,
    })
  );
};
