import { createHash, randomUUID } from "node:crypto";
import { Effect, Schedule, Duration } from "effect";
import {
  GatewayAuthRequest,
  GatewayAuthResponse,
  GatewayCaptureRequest,
  GatewayCaptureResponse,
  GatewayCancelRequest,
  GatewayCancelResponse,
  GatewayRefundRequest,
  GatewayRefundResponse,
  GatewayError,
} from "../engine/algebra.js";
import { chaosState, type ChaosState } from "./chaos.js";
import { AcquirerId } from "./router.js";

export interface TraceSpan {
  id: string;
  name: string;
  startedAt: number;
  durationMs: number;
  status: "OK" | "ERROR" | "FALLBACK";
  metadata?: Record<string, any>;
}

// Track transient drop retry attempts per payment intent
const transientAttempts = new Map<string, number>();

const simulatedGatewayId = (acquirer: AcquirerId, operation: string, key?: string): string =>
  `${acquirer.toLowerCase()}_${operation}_${key
    ? createHash("sha256").update(JSON.stringify([acquirer, operation, key])).digest("hex").slice(0, 32)
    : randomUUID().replaceAll("-", "")}`;

/**
 * Executes an authorization charge against a specific acquirer with:
 * 1. Runtime Chaos Injection (artificial latency, 504 timeouts, forced declines)
 * 2. Deterministic mock token handling (3DS OTP challenges, network drops, declines)
 * 3. High-resolution trace span recording for the Execution DAG / Waterfall
 */
export const executeChaosAwareCharge = (
  acquirerId: AcquirerId,
  req: GatewayAuthRequest,
  traceCollector: TraceSpan[],
  chaosSettings: Readonly<ChaosState> = chaosState
): Effect.Effect<GatewayAuthResponse, GatewayError> =>
  Effect.gen(function* () {
    const startTime = Date.now();
    const chaos = chaosSettings[acquirerId] ?? {
      latencyMs: 0,
      failureRate: 0,
      forceDecline: false,
    };

    // 1. Inject Artificial Latency (Chaos Engine)
    if (chaos.latencyMs > 0) {
      yield* Effect.sleep(`${chaos.latencyMs} millis`);
    }

    // 2. Persistent Network Failure (Exhausts Retries)
    const isFatalDrop =
      req.token === "tok_always_fail" ||
      req.token === "tok_network_fatal" ||
      req.token === "tok_timeout" ||
      req.token === "tok_error" ||
      req.token.includes("always_fail") ||
      req.token.includes("fatal") ||
      req.token.includes("timeout") ||
      req.token.includes("fail");

    if (isFatalDrop || Math.random() < chaos.failureRate) {
      const duration = Date.now() - startTime;
      traceCollector.push({
        id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
        name: `Acquirer Auth: ${acquirerId}`,
        startedAt: startTime,
        durationMs: duration,
        status: "ERROR",
        metadata: {
          error: "504 Gateway Timeout (Simulated Chaos)",
          acquirer: acquirerId,
          currency: req.currency,
        },
      });

      return yield* Effect.fail(
        new GatewayError({
          code: "TIMEOUT",
          message: `${acquirerId} upstream failed with 504 Gateway Timeout (Injected Chaos)`,
        })
      );
    }

    // 3. Transient Network Drop (Fails twice, then succeeds on retry)
    const isTransientDrop =
      req.token === "tok_network_transient" ||
      req.token === "tok_flaky" ||
      req.token.includes("transient") ||
      req.token.includes("flaky");

    if (isTransientDrop) {
      const currentAttempts = transientAttempts.get(req.intentId) ?? 0;
      if (currentAttempts < 2) {
        transientAttempts.set(req.intentId, currentAttempts + 1);
        const duration = Date.now() - startTime;
        traceCollector.push({
          id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
          name: `Acquirer Auth: ${acquirerId} (Transient Drop)`,
          startedAt: startTime,
          durationMs: duration,
          status: "ERROR",
          metadata: {
            error: "Transient Network Drop",
            attempt: currentAttempts + 1,
            acquirer: acquirerId,
          },
        });

        return yield* Effect.fail(
          new GatewayError({
            code: "TIMEOUT",
            message: `Transient network drop on attempt ${currentAttempts + 1}`,
          })
        );
      }
      transientAttempts.delete(req.intentId);
    }

    // 4. Handle 3D-Secure Challenge Flow
    const is3DS =
      req.token === "tok_challenge_required" ||
      req.token === "tok_3ds" ||
      req.token === "tok_challenge" ||
      req.token === "tok_three_ds" ||
      req.token.includes("3ds") ||
      req.token.includes("challenge");

    if (is3DS) {
      const duration = Date.now() - startTime;
      traceCollector.push({
        id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
        name: `Acquirer Auth: ${acquirerId} (3DS Required)`,
        startedAt: startTime,
        durationMs: duration,
        status: "OK",
        metadata: { result: "ACTION_REQUIRED", acquirer: acquirerId },
      });

      return {
        status: "ACTION_REQUIRED",
        redirectUrl: `/otp-challenge?intent=${encodeURIComponent(req.intentId)}`,
        acquirerId,
      };
    }

    // 5. Handle Business Decline (Terminal, no retry)
    if (
      chaos.forceDecline ||
      req.token === "tok_declined" ||
      req.token === "tok_card_declined" ||
      req.token.includes("decline")
    ) {
      const duration = Date.now() - startTime;
      traceCollector.push({
        id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
        name: `Acquirer Auth: ${acquirerId}`,
        startedAt: startTime,
        durationMs: duration,
        status: "OK",
        metadata: { result: "DECLINED", reason: "Insufficient Funds" },
      });

      return {
        status: "DECLINED",
        reason: "Card issuer declined transaction: Insufficient funds",
        code: "INSUFFICIENT_FUNDS",
      };
    }

    // 6. Successful Authorization
    const duration = Date.now() - startTime;
    const txId = simulatedGatewayId(acquirerId, "ch", req.operationKey);

    traceCollector.push({
      id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
      name: `Acquirer Auth: ${acquirerId}`,
      startedAt: startTime,
      durationMs: duration,
      status: "OK",
      metadata: {
        result: "APPROVED",
        gatewayTxId: txId,
        currency: req.currency,
      },
    });

    return {
      status: "APPROVED",
      gatewayTxId: txId,
    };
  });

/**
 * Standard charge executor with exponential backoff retries.
 * Used by unit tests and default fallback adapters.
 */
export const executeGatewayCharge = (
  req: GatewayAuthRequest,
  traceCollector: TraceSpan[] = []
): Effect.Effect<GatewayAuthResponse, GatewayError> => {
  const retryPolicy = Schedule.exponential(Duration.millis(50)).pipe(
    Schedule.intersect(Schedule.recurs(3))
  );

  return executeChaosAwareCharge("STRIPE", req, traceCollector).pipe(
    Effect.retry(retryPolicy)
  );
};

/**
 * Simulates a capture against an already-authorized gateway transaction.
 * Capture is deliberately separate from authorization so the ledger is only
 * committed once the gateway confirms the funds were captured.
 */
export const executeChaosAwareCapture = (
  acquirerId: AcquirerId,
  req: GatewayCaptureRequest,
  traceCollector: TraceSpan[] = [],
  chaosSettings: Readonly<ChaosState> = chaosState
): Effect.Effect<GatewayCaptureResponse, GatewayError> =>
  Effect.gen(function* () {
    const startTime = Date.now();
    const chaos = chaosSettings[acquirerId] ?? {
      latencyMs: 0,
      failureRate: 0,
      forceDecline: false,
    };

    if (chaos.latencyMs > 0) {
      yield* Effect.sleep(`${chaos.latencyMs} millis`);
    }

    if (req.gatewayTransactionId.includes("capture_fail")) {
      traceCollector.push({
        id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
        name: `Acquirer Capture: ${acquirerId}`,
        startedAt: startTime,
        durationMs: Date.now() - startTime,
        status: "ERROR",
        metadata: { error: "Capture rejected", acquirer: acquirerId },
      });
      return yield* Effect.fail(new GatewayError({
        code: "CAPTURE_FAILED",
        message: `${acquirerId} rejected capture`,
      }));
    }

    const gatewayCaptureId = simulatedGatewayId(acquirerId, "cap", req.operationKey);
    traceCollector.push({
      id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
      name: `Acquirer Capture: ${acquirerId}`,
      startedAt: startTime,
      durationMs: Date.now() - startTime,
      status: "OK",
      metadata: { result: "CAPTURED", gatewayCaptureId, currency: req.currency },
    });

    return { status: "CAPTURED", gatewayCaptureId };
  });


/** Simulates releasing an existing authorization before capture. */
export const executeChaosAwareCancel = (
  acquirerId: AcquirerId,
  req: GatewayCancelRequest,
  traceCollector: TraceSpan[] = [],
  chaosSettings: Readonly<ChaosState> = chaosState
): Effect.Effect<GatewayCancelResponse, GatewayError> =>
  Effect.gen(function* () {
    const startTime = Date.now();
    const chaos = chaosSettings[acquirerId] ?? { latencyMs: 0, failureRate: 0, forceDecline: false };
    if (chaos.latencyMs > 0) yield* Effect.sleep(`${chaos.latencyMs} millis`);

    if (req.gatewayTransactionId.includes("cancel_fail")) {
      traceCollector.push({
        id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
        name: `Acquirer Cancel: ${acquirerId}`,
        startedAt: startTime,
        durationMs: Date.now() - startTime,
        status: "ERROR",
        metadata: { error: "Cancellation rejected", acquirer: acquirerId },
      });
      return yield* Effect.fail(new GatewayError({
        code: "CANCEL_FAILED",
        message: `${acquirerId} rejected cancellation`,
      }));
    }

    const gatewayCancellationId = simulatedGatewayId(acquirerId, "cancel", req.operationKey);
    traceCollector.push({
      id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
      name: `Acquirer Cancel: ${acquirerId}`,
      startedAt: startTime,
      durationMs: Date.now() - startTime,
      status: "OK",
      metadata: { result: "CANCELLED", gatewayCancellationId, currency: req.currency },
    });
    return { status: "CANCELLED", gatewayCancellationId };
  });

/** Simulates a refund against a previously captured gateway transaction. */
export const executeChaosAwareRefund = (
  acquirerId: AcquirerId,
  req: GatewayRefundRequest,
  traceCollector: TraceSpan[] = [],
  chaosSettings: Readonly<ChaosState> = chaosState
): Effect.Effect<GatewayRefundResponse, GatewayError> =>
  Effect.gen(function* () {
    const startTime = Date.now();
    const chaos = chaosSettings[acquirerId] ?? { latencyMs: 0, failureRate: 0, forceDecline: false };
    if (chaos.latencyMs > 0) yield* Effect.sleep(`${chaos.latencyMs} millis`);

    if (req.gatewayTransactionId.includes("refund_fail")) {
      traceCollector.push({
        id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
        name: `Acquirer Refund: ${acquirerId}`,
        startedAt: startTime,
        durationMs: Date.now() - startTime,
        status: "ERROR",
        metadata: { error: "Refund rejected", acquirer: acquirerId },
      });
      return yield* Effect.fail(new GatewayError({
        code: "REFUND_FAILED",
        message: `${acquirerId} rejected refund`,
      }));
    }

    const gatewayRefundId = simulatedGatewayId(acquirerId, "ref", req.operationKey);
    traceCollector.push({
      id: `span_${Date.now()}_${acquirerId.toLowerCase()}`,
      name: `Acquirer Refund: ${acquirerId}`,
      startedAt: startTime,
      durationMs: Date.now() - startTime,
      status: "OK",
      metadata: { result: "REFUNDED", gatewayRefundId, currency: req.currency, amount: req.amount.toString() },
    });
    return { status: "REFUNDED", gatewayRefundId };
  });
