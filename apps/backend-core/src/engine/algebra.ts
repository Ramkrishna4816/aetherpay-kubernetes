import { Context, Effect, Data } from "effect";
import { PaymentIntentId, PaymentIntentState, MinorUnits, Currency } from "../domain/paymentIntent.js";
import type { PaymentEvent } from "../events.js";

export class LockAcquisitionError extends Data.TaggedError("LockAcquisitionError")<{
  readonly key: string;
  readonly message: string;
}> {}

export class IntentNotFoundError extends Data.TaggedError("IntentNotFoundError")<{
  readonly intentId: PaymentIntentId;
}> {}

export class EnginePersistenceError extends Data.TaggedError("EnginePersistenceError")<{
  readonly operation: string;
  readonly message: string;
}> {}

export class LedgerPostingError extends Data.TaggedError("LedgerPostingError")<{
  readonly message: string;
}> {}

export class GatewayError extends Data.TaggedError("GatewayError")<{
  readonly code: string;
  readonly message: string;
}> {}

export interface LedgerEntry {
  readonly id: string;
  readonly intentId: PaymentIntentId;
  readonly debitAccount: string;
  readonly creditAccount: string;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly feeAccount?: string;
  readonly feeAmount?: MinorUnits;
  readonly timestamp: Date;
}

export interface GatewayCaptureRequest {
  readonly intentId: PaymentIntentId;
  readonly gatewayTransactionId: string;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly operationKey?: string;
}

export interface GatewayRefundRequest {
  readonly intentId: PaymentIntentId;
  readonly gatewayTransactionId: string;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly operationKey?: string;
}

export type GatewayRefundResponse =
  | { readonly status: "REFUNDED"; readonly gatewayRefundId: string };

export interface GatewayCancelRequest {
  readonly intentId: PaymentIntentId;
  readonly gatewayTransactionId: string;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly operationKey?: string;
}

export type GatewayCancelResponse =
  | { readonly status: "CANCELLED"; readonly gatewayCancellationId: string };

export interface GatewayAuthRequest {
  readonly token: string;
  readonly amount: MinorUnits;
  readonly currency: Currency;
  readonly intentId: PaymentIntentId;
  readonly operationKey?: string;
  readonly acquirerId?: string;
}

export type GatewayCaptureResponse =
  | { readonly status: "CAPTURED"; readonly gatewayCaptureId: string };

export type GatewayAuthResponse =
  | { readonly status: "APPROVED"; readonly gatewayTxId: string }
  | { readonly status: "ACTION_REQUIRED"; readonly redirectUrl: string; readonly acquirerId?: string }
  | { readonly status: "DECLINED"; readonly reason: string; readonly code: string };

export class EngineF extends Context.Tag("EngineF")<
  EngineF,
  {
    readonly acquireLock: (
      key: string,
      ttlMs: number
    ) => Effect.Effect<boolean, LockAcquisitionError>;

    readonly releaseLock: (key: string) => Effect.Effect<void>;

    readonly getState: (
      id: PaymentIntentId
    ) => Effect.Effect<PaymentIntentState | null, EnginePersistenceError>;

    readonly setState: (
      id: PaymentIntentId,
      state: PaymentIntentState,
      event?: PaymentEvent
    ) => Effect.Effect<void, EnginePersistenceError>;

    readonly recordJournalEntry: (
      entry: LedgerEntry
    ) => Effect.Effect<void, LedgerPostingError | EnginePersistenceError>;

    readonly dispatchGatewayAuth: (
      req: GatewayAuthRequest
    ) => Effect.Effect<GatewayAuthResponse, GatewayError>;

    readonly dispatchGatewayCapture: (
      req: GatewayCaptureRequest
    ) => Effect.Effect<GatewayCaptureResponse, GatewayError>;

    readonly dispatchGatewayCancel: (
      req: GatewayCancelRequest
    ) => Effect.Effect<GatewayCancelResponse, GatewayError>;

    readonly dispatchGatewayRefund: (
      req: GatewayRefundRequest
    ) => Effect.Effect<GatewayRefundResponse, GatewayError>;

    readonly recordRefundTransaction: (
      transaction: import("../ledger/types.js").JournalTransaction
    ) => Effect.Effect<void, LedgerPostingError | EnginePersistenceError>;
  }
>() {}
