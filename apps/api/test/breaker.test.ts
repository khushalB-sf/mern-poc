/**
 * T-41, subtask 3: Redis down must add no per-request latency, and must not remove the limit.
 * (1) the breaker as a state machine, with a fake clock; (2) the store around it, through real express-rate-limit;
 * (3) the real ioredis client against a refused port, a black hole and a reset, with a CONTROL that shows the cost the breaker removes.
 * There is no real Redis here (see docs/201/T-41-resilience.md, Decision 4): recovery against a Redis that comes back is test/drill.test.ts.
 */
import net, { type AddressInfo } from 'node:net';
import express from 'express';
import { MemoryStore, type Store } from 'express-rate-limit';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { CircuitBreaker, type BreakerState } from '../src/http/breaker.js';
import { limiter, perIpLimit, useRateLimitStore } from '../src/http/rateLimit.js';
import { BreakerStore, redisStoreFactory } from '../src/http/redisStore.js';

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}
const fail = () => Promise.reject(new Error('redis down'));
const ok = (v: string) => () => Promise.resolve(v);

describe('the breaker', () => {
  it('stays closed while failures are not in a row', async () => {
    const b = new CircuitBreaker({ failureThreshold: 3 });
    for (const step of [fail, fail, ok('x'), fail, fail, ok('x')])
      await b.run(step as () => Promise<string>, ok('fb'));
    expect(b.state).toBe('closed');
  });

  it('a failure is answered by the fallback, never thrown at the caller', async () => {
    const b = new CircuitBreaker();
    expect(await b.run(fail, ok('fallback'))).toBe('fallback');
  });

  it('opens after the threshold in a row, and then does NOT call the helper at all', async () => {
    const primary = vi.fn(fail);
    const b = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 5000, ...clock() });
    for (let i = 0; i < 3; i++) await b.run(primary, ok('fb'));
    expect(b.state).toBe('open');
    expect(primary).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 100; i++) expect(await b.run(primary, ok('fb'))).toBe('fb');
    expect(primary).toHaveBeenCalledTimes(3); // 100 more requests, zero more calls to the failing helper
  });

  it('stays open for the whole cooldown, then lets exactly ONE call through while the rest keep using the fallback', async () => {
    const c = clock();
    const primary = vi.fn(fail);
    const b = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5000, now: c.now });
    await b.run(primary, ok('fb'));
    expect(b.state).toBe('open');
    c.advance(4999);
    await b.run(primary, ok('fb'));
    expect(primary).toHaveBeenCalledTimes(1); // still cooling down
    c.advance(1);
    let release!: () => void;
    const slowTrial = new Promise<string>((r) => (release = () => r('redis')));
    const trial = b.run(() => slowTrial, ok('fb')); // the one trial, still in flight
    expect(b.state).toBe('half-open');
    expect(await b.run(primary, ok('fb'))).toBe('fb'); // everyone else does not wait for it, and does not call the helper
    expect(primary).toHaveBeenCalledTimes(1);
    release();
    expect(await trial).toBe('redis');
    expect(b.state).toBe('closed');
  });

  it('a failed trial re-opens it and the cooldown starts again', async () => {
    const c = clock();
    const primary = vi.fn(fail);
    const b = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5000, now: c.now });
    await b.run(primary, ok('fb'));
    c.advance(5000);
    await b.run(primary, ok('fb')); // the trial fails
    expect(b.state).toBe('open');
    expect(primary).toHaveBeenCalledTimes(2);
    c.advance(4999);
    await b.run(primary, ok('fb'));
    expect(primary).toHaveBeenCalledTimes(2); // a fresh full cooldown, not the old one
    c.advance(1);
    await b.run(ok('back'), ok('fb'));
    expect(b.state).toBe('closed');
  });

  it('reports each state change once, for the log line and the alert', async () => {
    const c = clock();
    const seen: BreakerState[] = [];
    const b = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 1000,
      now: c.now,
      onChange: (s) => seen.push(s),
    });
    await b.run(fail, ok('fb'));
    await b.run(fail, ok('fb'));
    await b.run(fail, ok('fb'));
    c.advance(1000);
    await b.run(fail, ok('fb'));
    c.advance(1000);
    await b.run(ok('x'), ok('fb'));
    expect(seen).toEqual(['open', 'half-open', 'open', 'half-open', 'closed']);
  });
});

describe('the store: the limit survives the outage', () => {
  const throwing: Store = {
    increment: () => Promise.reject(new Error('redis down')),
    decrement: () => Promise.reject(new Error('redis down')),
    resetKey: () => Promise.reject(new Error('redis down')),
  };

  it('with Redis failing, the limit still holds (per process) instead of failing open', async () => {
    useRateLimitStore(
      (prefix) => new BreakerStore(throwing, new MemoryStore(), new CircuitBreaker(), prefix),
    );
    try {
      const app = express();
      app.use(perIpLimit(2));
      app.get('/', (_req, res) => void res.json({ ok: true }));
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await request(app).get('/')).status);
      expect(statuses).toEqual([200, 200, 429, 429]); // the third and fourth are refused: not a free brute-force window
    } finally {
      useRateLimitStore(undefined);
    }
  });

  it('a start with Redis down does not stop the app (init failure is swallowed)', async () => {
    const store = new BreakerStore(
      { ...throwing, init: () => Promise.reject(new Error('NOSCRIPT uploading script failed')) },
      new MemoryStore(),
      new CircuitBreaker(),
      'p:',
    );
    await expect(store.init({ windowMs: 1000 } as never)).resolves.toBeUndefined();
  });

  it('probes keep counting in memory even when a shared store is configured', async () => {
    const touched = vi.fn();
    useRateLimitStore(() => {
      touched();
      return throwing;
    });
    try {
      const app = express();
      app.use(perIpLimit(1, undefined, { shared: false }));
      app.get('/', (_req, res) => void res.json({ ok: true }));
      expect((await request(app).get('/')).status).toBe(200);
      expect((await request(app).get('/')).status).toBe(429); // counted, in memory
      expect(touched).not.toHaveBeenCalled(); // the shared store was never asked for
    } finally {
      useRateLimitStore(undefined);
    }
  });

  it('a local limiter still takes its number, so the limiters created after it keep theirs', () => {
    const prefixes: string[] = [];
    useRateLimitStore((prefix) => {
      prefixes.push(prefix);
      return new MemoryStore();
    });
    try {
      limiter({}); // rl:N
      limiter({}, { shared: false }); // takes rl:N+1 and does not use it
      limiter({}); // rl:N+2
      const n = Number(/rl:(\d+):/.exec(prefixes[0]!)![1]);
      expect(prefixes.map((p) => Number(/rl:(\d+):/.exec(p)![1]))).toEqual([n, n + 2]);
    } finally {
      useRateLimitStore(undefined);
    }
  });
});

describe('real ioredis against a Redis that is gone', () => {
  const holes = new Set<net.Socket>();
  const servers: net.Server[] = [];
  const listen = async (onConn: (s: net.Socket) => void) => {
    const srv = net.createServer(onConn);
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    return (srv.address() as AddressInfo).port;
  };
  const closedPort = async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    await new Promise((r) => srv.close(r));
    return port;
  };
  afterAll(() => {
    for (const s of holes) s.destroy();
    for (const s of servers) s.close();
  });

  const modes = {
    refused: () => closedPort(),
    'black hole (accepts, never answers)': () => listen((s) => holes.add(s)),
    reset: () => listen((s) => s.destroy()),
  };

  /** Times `n` sequential requests through `stack` limiters. */
  async function timeRequests(
    port: number,
    stack: number,
    n: number,
    breaker: { failureThreshold?: number },
  ) {
    const { client, factory } = redisStoreFactory(`redis://127.0.0.1:${port}`, breaker);
    useRateLimitStore(factory);
    const app = express();
    for (let i = 0; i < stack; i++) app.use(perIpLimit(1000));
    app.get('/', (_req, res) => void res.json({ ok: true }));
    try {
      const times: number[] = [];
      for (let i = 0; i < n; i++) {
        const t0 = performance.now();
        const res = await request(app).get('/');
        times.push(performance.now() - t0);
        expect(res.status).toBe(200); // never an error to the caller, whatever Redis does
      }
      return times;
    } finally {
      useRateLimitStore(undefined);
      client.disconnect();
    }
  }

  for (const [label, start] of Object.entries(modes)) {
    it(`${label}: without a breaker every request pays (the control)`, async () => {
      const times = await timeRequests(await start(), 1, 4, {
        failureThreshold: Number.MAX_SAFE_INTEGER,
      });
      // Not every request: ioredis's reconnect timer sometimes fails a command at once. Over the three after the first, the sum shows it.
      expect(times.slice(1).reduce((a, b) => a + b, 0)).toBeGreaterThan(300); // each of these requests waited for Redis to fail
    }, 30_000);

    it(`${label}: with the breaker, two stacked limiters cost nothing once it has opened`, async () => {
      const times = await timeRequests(await start(), 2, 10, {});
      const afterTrip = times.slice(4); // three failures open it; the 4th request may still be in flight
      expect(Math.max(...afterTrip)).toBeLessThan(120);
      expect(Math.max(...times.slice(0, 3))).toBeLessThan(1500); // finding out costs at most two command timeouts per request
    }, 30_000);
  }
});
