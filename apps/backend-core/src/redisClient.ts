/**
 * Minimal structural interface for the Redis operations AetherPay uses.
 *
 * ioredis v5 exposes its constructor through `export =`, which can be awkward
 * to use as a type under this repository's TypeScript module settings. Keeping
 * the application boundary structural also makes the engine easy to test with
 * lightweight Redis doubles.
 */
export interface RedisClient {
  get(key: string): Promise<string | null>;
  /** Redis commands used by AetherPay. Variadic signatures accommodate ioredis overloads and test doubles. */
  set(...args: any[]): Promise<any>;
  del(key: string): Promise<number>;
  eval(...args: any[]): Promise<any>;
  xadd(...args: any[]): Promise<any>;
  xgroup(...args: any[]): Promise<any>;
  xreadgroup(...args: any[]): Promise<any>;
  xack(...args: any[]): Promise<any>;
  xautoclaim(...args: any[]): Promise<any>;
  ping(): Promise<string>;
}
