import { Redis } from 'ioredis';
import { MemoryStore, type Options, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { CircuitBreaker, type BreakerOptions } from './breaker.js';

/** Redis answers a counter increment in a few ms. A quarter of a second already means "unhealthy". (Was 1000: every request paid it.) */
export const REDIS_COMMAND_TIMEOUT_MS = 250;
/** Time to open the connection. ioredis's own default is 10 000. */
export const REDIS_CONNECT_TIMEOUT_MS = 1_000;

/**
 * A rate-limit store that survives its Redis being down (T-41, Decision 3). While the breaker is closed the counters are in Redis, shared
 * by every API instance. While it is open they are in THIS process's memory: the protection is kept (a login limiter that fails open
 * is a free brute-force window) but only per instance, so with N instances an attacker gets up to N times the allowance, never
 * unlimited.
 */
export class BreakerStore implements Store {
  localKeys = false;
  constructor(
    private readonly primary: Store,
    private readonly fallback: Store,
    private readonly breaker: CircuitBreaker,
    readonly prefix: string,
  ) {}

  async init(options: Options) {
    // A Redis that is down at boot must not stop the app from starting, and its failure here is not a breaker failure: the real
    // calls decide that. (rate-limit-redis reloads its script on the first call after Redis is back.)
    await Promise.resolve(this.primary.init?.(options)).catch(() => {});
    await this.fallback.init?.(options);
  }
  increment(key: string) {
    return this.breaker.run(
      async () => this.primary.increment(key),
      async () => this.fallback.increment(key),
    );
  }
  decrement(key: string) {
    return this.breaker.run(
      async () => this.primary.decrement(key),
      async () => this.fallback.decrement(key),
    );
  }
  resetKey(key: string) {
    return this.breaker.run(
      async () => this.primary.resetKey(key),
      async () => this.fallback.resetKey(key),
    );
  }
  shutdown() {
    return this.fallback.shutdown?.();
  }
}

/** A Redis-backed store factory for the rate limiters. The caller owns (and closes) the client. */
export function redisStoreFactory(url: string, breakerOptions: BreakerOptions = {}) {
  const client = new Redis(url, {
    maxRetriesPerRequest: 1,
    commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
  });
  client.on('error', () => {}); // outages are handled per request (the breaker), not as a crash
  // ONE breaker for the one Redis: if it is down for one limiter it is down for all of them, so a second limiter in the same
  // request (login has two) costs nothing once the first has found out.
  const breaker = new CircuitBreaker(breakerOptions);
  const factory = (prefix: string): Store =>
    new BreakerStore(
      new RedisStore({
        prefix,
        sendCommand: (command: string, ...args: string[]) =>
          client.call(command, ...args) as Promise<RedisReply>,
      }),
      new MemoryStore(),
      breaker,
      prefix,
    );
  return { client, factory, breaker };
}
