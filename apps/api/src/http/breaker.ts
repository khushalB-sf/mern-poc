/**
 * A circuit breaker (T-41, docs/201/T-41-resilience.md, Decision 3): when a helper is failing, stop asking it, so that every request
 * does not pay for finding that out again.
 *
 *   closed    use the helper. A failure counts; a success resets the count to zero.
 *   open      N failures IN A ROW: do not call the helper at all, use the fallback (~0 ms) for `cooldownMs`.
 *   half-open after the cooldown, ONE call tries the helper while every other call keeps using the fallback.
 *             The trial succeeds: closed. It fails: open again.
 *
 * The breaker adds no time limit of its own: the helper must fail fast by itself (ioredis `commandTimeout`). It decides what to do
 * AFTER failures, not how long to wait for one. It never throws: a failure becomes the fallback's answer.
 */
export type BreakerState = 'closed' | 'open' | 'half-open';

export interface BreakerOptions {
  /** Failures in a row that open the breaker. */
  failureThreshold?: number;
  /** How long it stays open before one trial call. */
  cooldownMs?: number;
  /** Injectable so a test does not have to wait. */
  now?: () => number;
  /** Called once per state change: the hook for a log line, a metric, an alert. */
  onChange?: (state: BreakerState, info: { failures: number }) => void;
}

export class CircuitBreaker {
  state: BreakerState = 'closed';
  private failures = 0;
  private openedAt = 0;
  private trialInFlight = false;
  private readonly threshold: number;
  private readonly cooldown: number;
  private readonly now: () => number;
  private readonly onChange: NonNullable<BreakerOptions['onChange']>;

  constructor(opts: BreakerOptions = {}) {
    this.threshold = opts.failureThreshold ?? 3;
    this.cooldown = opts.cooldownMs ?? 5_000;
    this.now = opts.now ?? Date.now;
    this.onChange = opts.onChange ?? (() => {});
  }

  private to(state: BreakerState) {
    if (this.state === state) return;
    this.state = state;
    this.onChange(state, { failures: this.failures });
  }

  async run<T>(primary: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (this.state === 'open') {
      if (this.now() - this.openedAt < this.cooldown) return fallback();
      this.to('half-open');
    }
    if (this.state === 'half-open') {
      if (this.trialInFlight) return fallback(); // one trial at a time; the rest do not queue behind it
      this.trialInFlight = true;
      try {
        const result = await primary();
        this.failures = 0;
        this.to('closed');
        return result;
      } catch {
        this.openedAt = this.now();
        this.to('open'); // the cooldown restarts
        return fallback();
      } finally {
        this.trialInFlight = false;
      }
    }
    try {
      const result = await primary();
      this.failures = 0;
      return result;
    } catch {
      this.failures += 1;
      if (this.failures >= this.threshold) {
        this.openedAt = this.now();
        this.to('open');
      }
      return fallback();
    }
  }
}
