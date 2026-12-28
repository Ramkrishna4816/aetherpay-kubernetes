export interface AcquirerHealthConfig {
  latencyMs: number;
  failureRate: number; // 0 to 1 (e.g. 0.8 = 80% chance of 504)
  forceDecline: boolean;
}

export interface ChaosState {
  STRIPE: AcquirerHealthConfig;
  ADYEN: AcquirerHealthConfig;
  CHECKOUT: AcquirerHealthConfig;
}

const healthyState = (): ChaosState => ({
  STRIPE: { latencyMs: 0, failureRate: 0, forceDecline: false },
  ADYEN: { latencyMs: 0, failureRate: 0, forceDecline: false },
  CHECKOUT: { latencyMs: 0, failureRate: 0, forceDecline: false },
});

/** Fault-free default for direct connector calls. */
export const chaosState: Readonly<ChaosState> = healthyState();

const maxMerchants = 2000;

/** Process-local value per merchant, evicting the least recently used entry at the cap. */
export const makeMerchantRegistry = <T>(create: () => T, limit = maxMerchants) => {
  const entries = new Map<string, T>();
  return (merchantId: string): T => {
    const value = entries.get(merchantId) ?? create();
    entries.delete(merchantId);
    entries.set(merchantId, value);
    if (entries.size > limit) entries.delete(entries.keys().next().value!);
    return value;
  };
};

/** Fault injection is isolated by merchant so one tenant cannot disturb another. */
export const merchantChaos = makeMerchantRegistry(healthyState);

export const updateAcquirerChaos = (merchantId: string, acquirer: keyof ChaosState, config: Partial<AcquirerHealthConfig>) => {
  const state = merchantChaos(merchantId);
  state[acquirer] = { ...state[acquirer], ...config };
  return state;
};
