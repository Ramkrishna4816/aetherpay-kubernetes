import { Context, Effect, Ref, HashMap, Data } from "effect";

export type AcquirerId = "STRIPE" | "ADYEN" | "CHECKOUT";

export class ClosedState extends Data.TaggedClass("Closed")<{
  readonly consecutiveFailures: number;
}> {}

export class OpenState extends Data.TaggedClass("Open")<{
  readonly openedAt: number;
  readonly reason: string;
}> {}

export class HalfOpenState extends Data.TaggedClass("HalfOpen")<{
  readonly probeSuccessCount: number;
}> {}

export type CircuitBreakerState = ClosedState | OpenState | HalfOpenState;

export interface CircuitBreakerService {
  readonly getStatus: (acquirerId: AcquirerId) => Effect.Effect<CircuitBreakerState>;
  readonly canExecute: (acquirerId: AcquirerId) => Effect.Effect<boolean>;
  readonly recordSuccess: (acquirerId: AcquirerId) => Effect.Effect<void>;
  readonly recordFailure: (acquirerId: AcquirerId, reason: string) => Effect.Effect<CircuitBreakerState>;
  readonly reset: (acquirerId: AcquirerId) => Effect.Effect<void>;
}

export interface CircuitBreakerConfig {
  readonly failureThreshold: number; // consecutive network/5xx drops before tripping
  readonly cooldownMs: number;        // time in OPEN state before trying HALF_OPEN
  readonly recoveryThreshold: number; // successful probes in HALF_OPEN to return to CLOSED
}

export const DEFAULT_CIRCUIT_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 3,
  cooldownMs: 5000,
  recoveryThreshold: 2,
};

export class CircuitBreakerOpenError extends Data.TaggedError("CircuitBreakerOpenError")<{
  readonly acquirerId: AcquirerId;
  readonly openedAt: number;
  readonly message: string;
}> {}

export class CircuitBreakerRegistry extends Context.Tag("CircuitBreakerRegistry")<
  CircuitBreakerRegistry,
  CircuitBreakerService
>() {}

export const makeCircuitBreakerLive = (
  config: CircuitBreakerConfig = DEFAULT_CIRCUIT_CONFIG
) =>
  Effect.gen(function* () {
    const statesRef = yield* Ref.make(HashMap.empty<AcquirerId, CircuitBreakerState>());

    const getOrInitState = (acquirerId: AcquirerId): Effect.Effect<CircuitBreakerState> =>
      Ref.get(statesRef).pipe(
        Effect.map((map) => {
          const existing = HashMap.get(map, acquirerId);
          return existing._tag === "Some"
            ? existing.value
            : new ClosedState({ consecutiveFailures: 0 });
        })
      );

    const getStatus = (acquirerId: AcquirerId): Effect.Effect<CircuitBreakerState> =>
      Effect.gen(function* () {
        const state = yield* getOrInitState(acquirerId);
        const now = Date.now();

        // Check if OPEN cooldown has elapsed -> move to HALF_OPEN
        if (state._tag === "Open" && now - state.openedAt >= config.cooldownMs) {
          const halfOpen = new HalfOpenState({ probeSuccessCount: 0 });
          yield* Ref.update(statesRef, (map) => HashMap.set(map, acquirerId, halfOpen));
          return halfOpen;
        }

        return state;
      });

    const canExecute = (acquirerId: AcquirerId): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const state = yield* getStatus(acquirerId);
        return state._tag === "Closed" || state._tag === "HalfOpen";
      });

    const recordSuccess = (acquirerId: AcquirerId): Effect.Effect<void> =>
      Ref.update(statesRef, (map) => {
        const current = HashMap.get(map, acquirerId);
        const state =
          current._tag === "Some" ? current.value : new ClosedState({ consecutiveFailures: 0 });

        if (state._tag === "HalfOpen") {
          const nextCount = state.probeSuccessCount + 1;
          if (nextCount >= config.recoveryThreshold) {
            // Fully recovered
            return HashMap.set(map, acquirerId, new ClosedState({ consecutiveFailures: 0 }));
          }
          return HashMap.set(
            map,
            acquirerId,
            new HalfOpenState({ probeSuccessCount: nextCount })
          );
        }

        // In CLOSED, a success resets any accumulated transient failures
        return HashMap.set(map, acquirerId, new ClosedState({ consecutiveFailures: 0 }));
      });

    const recordFailure = (
      acquirerId: AcquirerId,
      reason: string
    ): Effect.Effect<CircuitBreakerState> =>
      Ref.modify(statesRef, (map): readonly [CircuitBreakerState, HashMap.HashMap<AcquirerId, CircuitBreakerState>] => {
        const current = HashMap.get(map, acquirerId);
        const state =
          current._tag === "Some" ? current.value : new ClosedState({ consecutiveFailures: 0 });
        const now = Date.now();

        if (state._tag === "HalfOpen") {
          // A single failure during probe immediately trips back to OPEN
          const open = new OpenState({ openedAt: now, reason: `Probe failed: ${reason}` });
          return [open, HashMap.set(map, acquirerId, open)];
        }

        if (state._tag === "Closed") {
          const failures = state.consecutiveFailures + 1;
          if (failures >= config.failureThreshold) {
            // Tripped!
            const open = new OpenState({
              openedAt: now,
              reason: `Threshold exceeded (${failures}/${config.failureThreshold}): ${reason}`,
            });
            return [open, HashMap.set(map, acquirerId, open)];
          }
          const updatedClosed = new ClosedState({ consecutiveFailures: failures });
          return [updatedClosed, HashMap.set(map, acquirerId, updatedClosed)];
        }

        return [state, map];
      });

    const reset = (acquirerId: AcquirerId): Effect.Effect<void> =>
      Ref.update(statesRef, (map) =>
        HashMap.set(map, acquirerId, new ClosedState({ consecutiveFailures: 0 }))
      );

    return CircuitBreakerRegistry.of({
      getStatus,
      canExecute,
      recordSuccess,
      recordFailure,
      reset,
    });
  });