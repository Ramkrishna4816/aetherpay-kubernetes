import { Effect, Data, Duration } from "effect";
import {
  GatewayAuthRequest,
  GatewayAuthResponse,
  GatewayError,
} from "../engine/algebra.js";
import { CircuitBreakerService } from "./circuitBreaker.js";
import { recordCircuitBreakerTrip, recordGatewayFailover, recordGatewayRetry } from "../observability.js";

export type AcquirerId = "STRIPE" | "ADYEN" | "CHECKOUT";

export interface AcquirerAdapter {
  readonly id: AcquirerId;
  readonly feeBps: number;
  readonly execute: (
    req: GatewayAuthRequest
  ) => Effect.Effect<GatewayAuthResponse, GatewayError>;
}

export interface RoutingMetadata {
  readonly currency?: string;
  readonly cardBrand?: string;
}

export interface AuditRecord {
  readonly acquirer: AcquirerId;
  readonly status?: string;
  readonly error?: string;
}

export interface FailoverResult {
  readonly finalAcquirer: AcquirerId;
  readonly response: GatewayAuthResponse;
  readonly auditTrail: ReadonlyArray<AuditRecord>;
}

export class AllAcquirersExhaustedError extends Data.TaggedError("AllAcquirersExhaustedError")<{
  readonly attempts: ReadonlyArray<{ acquirer: AcquirerId; error: string }>;
}> {}

/**
 * Route resolution based on currency and card brand rules
 */
export const resolveAcquirerPriority = (metadata: RoutingMetadata): AcquirerId[] => {
  if (metadata.currency === "EUR") {
    return ["ADYEN", "STRIPE", "CHECKOUT"];
  }
  if (metadata.cardBrand === "AMEX") {
    return ["CHECKOUT", "STRIPE", "ADYEN"];
  }
  return ["STRIPE", "ADYEN", "CHECKOUT"];
};

/**
 * Default live/mock adapters for the HTTP API layer
 */
export const defaultAdapters: Record<AcquirerId, AcquirerAdapter> = {
  STRIPE: {
    id: "STRIPE",
    feeBps: 290,
    execute: (req) =>
      req.token === "tok_declined"
        ? Effect.succeed({
            status: "DECLINED",
            reason: "Insufficient Funds",
            code: "INSUFFICIENT_FUNDS",
          })
        : Effect.succeed({
            status: "APPROVED",
            gatewayTxId: `stripe_tx_${Date.now()}`,
          }),
  },
  ADYEN: {
    id: "ADYEN",
    feeBps: 260,
    execute: () =>
      Effect.succeed({
        status: "APPROVED",
        gatewayTxId: `adyen_tx_${Date.now()}`,
      }),
  },
  CHECKOUT: {
    id: "CHECKOUT",
    feeBps: 275,
    execute: () =>
      Effect.succeed({
        status: "APPROVED",
        gatewayTxId: `checkout_tx_${Date.now()}`,
      }),
  },
};

/**
 * Executes authorization through prioritized cascade with automatic failover
 */
const isRetryableGatewayError = (error: GatewayError): boolean =>
  error.code === "TIMEOUT" || error.code === "UPSTREAM_5XX" || error.code === "NETWORK_ERROR";

const executeWithRetries = (
  operation: () => Effect.Effect<GatewayAuthResponse, GatewayError>,
  maxAttempts = 3
): Effect.Effect<GatewayAuthResponse, GatewayError> =>
  Effect.gen(function* () {
    let lastError: GatewayError | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const result = yield* Effect.either(operation());
      if (result._tag === "Right") return result.right;
      lastError = result.left;
      if (!isRetryableGatewayError(result.left) || attempt === maxAttempts) {
        return yield* Effect.fail(result.left);
      }
      recordGatewayRetry();
      yield* Effect.sleep(Duration.millis(50 * 2 ** (attempt - 1)));
    }
    return yield* Effect.fail(lastError!);
  });

export const executeWithSmartFailover = (
  req: GatewayAuthRequest,
  metadata: RoutingMetadata = {},
  adapters: Record<AcquirerId, AcquirerAdapter> = defaultAdapters,
  circuitBreaker?: CircuitBreakerService
): Effect.Effect<FailoverResult, AllAcquirersExhaustedError> =>
  Effect.gen(function* () {
    const priority = resolveAcquirerPriority(metadata);
    const auditTrail: AuditRecord[] = [];
    const attempts: Array<{ acquirer: AcquirerId; error: string }> = [];

    for (const acquirerId of priority) {
      const adapter = adapters[acquirerId];
      if (!adapter) continue;

      if (circuitBreaker) {
        const allowed = yield* circuitBreaker.canExecute(acquirerId);
        if (!allowed) {
          auditTrail.push({ acquirer: acquirerId, error: "circuit_open" });
          attempts.push({ acquirer: acquirerId, error: "Circuit breaker is open" });
          recordGatewayFailover();
          continue;
        }
      }

      const attemptResult = yield* Effect.either(
        executeWithRetries(() => adapter.execute(req))
      );

      // Infrastructure / Network Timeout Error -> Cascade to next acquirer
      if (attemptResult._tag === "Left") {
        const errorMsg = attemptResult.left.message || `${acquirerId} timed out`;
        auditTrail.push({ acquirer: acquirerId, error: errorMsg });
        attempts.push({ acquirer: acquirerId, error: errorMsg });
        if (circuitBreaker) {
          const nextState = yield* circuitBreaker.recordFailure(acquirerId, errorMsg);
          if (nextState._tag === "Open") recordCircuitBreakerTrip();
        }
        recordGatewayFailover();
        continue;
      }

      const response = attemptResult.right;
      if (circuitBreaker) {
        yield* circuitBreaker.recordSuccess(acquirerId);
      }

      // Terminal business decline (e.g. INSUFFICIENT_FUNDS) -> Halt immediately
      if (response.status === "DECLINED") {
        auditTrail.push({ acquirer: acquirerId, status: "DECLINED" });
        return {
          finalAcquirer: acquirerId,
          response,
          auditTrail,
        };
      }

      // Successful approval or 3DS requirement
      auditTrail.push({ acquirer: acquirerId, status: response.status });
      return {
        finalAcquirer: acquirerId,
        response,
        auditTrail,
      };
    }

    return yield* Effect.fail(new AllAcquirersExhaustedError({ attempts }));
  });