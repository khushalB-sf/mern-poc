/**
 * T-41, subtask 4b: the failure drill. The BUILT api runs as a child process; the database is reached through a TCP proxy this test can
 * kill, and Redis is a fake this test can kill and restart (test/fakeRedis.ts: there is no real Redis here, so what is proved is OUR
 * handling of a Redis that goes away and comes back, not Redis itself).
 *
 * Questions the drill answers, in order:
 *   1. Database gone (refused): is the process still alive? does readiness say so? does a data request fail fast and honestly? does it
 *      recover WITHOUT a restart?
 *   2. Database silent (accepts, never answers): bounded by DB_CONNECT_TIMEOUT_MS, not by nginx's 30 s?
 *   3. Redis gone: do requests stay fast, and does the log say so once? Redis back (having forgotten its scripts): is it used again?
 *   4. Redis gone AND the rate limit is small: is the limit still enforced (per process), or did the outage open the door?
 */
import net, { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeRedis } from './fakeRedis.js';
import { buildWorld, cookieFor, makeDb, resetDb, testEnv, type World } from './helpers.js';
import { prepareHarness, startApi, type Api, type Harness } from './telemetry.harness.js';
import { testDatabaseUrl } from './testDb.js';

/** A TCP proxy to the real database that can be killed, brought back, or made silent. */
class DbProxy {
  port = 0;
  mode: 'forward' | 'silent' = 'forward';
  private server?: net.Server;
  private sockets = new Set<net.Socket>();
  constructor(private readonly target: { host: string; port: number }) {}

  async start(port = this.port) {
    const server = net.createServer((client) => {
      this.sockets.add(client);
      client.on('error', () => {});
      client.on('close', () => this.sockets.delete(client));
      if (this.mode === 'silent') return; // accepted and left hanging: what a firewalled or hung server looks like
      const upstream = net.connect(this.target.port, this.target.host);
      this.sockets.add(upstream);
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => {
        this.sockets.delete(upstream);
        client.destroy();
      });
      client.on('close', () => upstream.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }
  async stop() {
    for (const s of this.sockets) s.destroy();
    this.sockets = new Set();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise((r) => server.close(r));
  }
}

const real = new URL(testDatabaseUrl());
const proxy = new DbProxy({ host: real.hostname, port: Number(real.port || 5432) });
const redis = new FakeRedis();
const db = makeDb();
let h: Harness;
let world: World;
let api: Api;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(150);
  }
  return false;
}
const urlViaProxy = () => {
  const u = new URL(testDatabaseUrl());
  u.hostname = '127.0.0.1';
  u.port = String(proxy.port);
  return u.toString();
};
const env = (over: Record<string, string> = {}) => ({
  ...testEnv,
  DATABASE_URL: urlViaProxy(),
  REDIS_URL: redis.url,
  DB_CONNECT_TIMEOUT_MS: '1000',
  RATE_LIMIT_API_PER_MIN: '100000',
  RATE_LIMIT_OTHER_PER_MIN: '100000',
  ...over,
});
const get = (a: Api, path: string, authed = false) =>
  fetch(`http://127.0.0.1:${a.port}${path}`, {
    headers: authed ? { cookie: cookieFor(world.users.authorAcme.id) } : {},
  });

beforeAll(async () => {
  h = prepareHarness();
  await resetDb(db);
  world = await buildWorld(db);
  await proxy.start();
  await redis.start();
  api = await startApi(h, env());
}, 180_000);
afterAll(async () => {
  if (api?.alive()) await api.stop();
  await proxy.stop();
  await redis.stop();
  h?.cleanup();
  await db.$disconnect();
});

describe('failure drill', () => {
  it('baseline: everything up, and the rate limiter really talks to Redis', async () => {
    expect((await get(api, '/api/health/ready')).status).toBe(200);
    expect((await get(api, '/api/auth/me', true)).status).toBe(200);
    await get(api, '/api/questions', true);
    expect(redis.seen.EVALSHA ?? 0).toBeGreaterThan(0);
  });

  it('1. database gone (refused): alive, not ready, data requests fail fast with a 503, and it recovers with no restart', async () => {
    await proxy.stop();
    expect((await get(api, '/api/health/live')).status).toBe(200); // the process is fine; restarting it would not help
    expect((await get(api, '/api/health/ready')).status).toBe(503); // but it cannot serve: take it out of rotation

    const t0 = performance.now();
    const res = await get(api, '/api/auth/me', true);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('2');
    expect(await res.json()).toEqual({
      error: {
        code: 'UNAVAILABLE',
        message: 'The service is temporarily unavailable, try again in a moment',
      },
    });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(api.out()).toMatch(/database unavailable/);

    await proxy.start();
    expect(
      await until(async () => (await get(api, '/api/health/ready')).status === 200, 10_000),
    ).toBe(true);
    expect((await get(api, '/api/auth/me', true)).status).toBe(200); // same process, no restart
    expect(api.alive()).toBe(true);
  }, 60_000);

  it('2. database silent (accepts, never answers): a 503 at the connect bound (1 s here), not a 30 s hang', async () => {
    await proxy.stop();
    proxy.mode = 'silent';
    await proxy.start();
    const t0 = performance.now();
    const res = await get(api, '/api/auth/me', true);
    const took = performance.now() - t0;
    expect(res.status).toBe(503);
    expect(took).toBeGreaterThan(800); // it did wait for the bound...
    expect(took).toBeLessThan(3000); // ...and no longer
    expect((await get(api, '/api/health/live')).status).toBe(200);

    await proxy.stop();
    proxy.mode = 'forward';
    await proxy.start();
    expect(
      await until(async () => (await get(api, '/api/health/ready')).status === 200, 10_000),
    ).toBe(true);
  }, 60_000);

  it('3. Redis gone: requests stay 200 and fast once the breaker opens, the log says so once; Redis back (scripts forgotten): used again', async () => {
    await redis.stop();
    const times: number[] = [];
    for (let i = 0; i < 8; i++) {
      const t0 = performance.now();
      const res = await get(api, '/api/questions', true);
      times.push(performance.now() - t0);
      expect(res.status).toBe(200); // never an error to the caller
    }
    // Before the breaker each of these cost about a second. Three failures open it; after that Redis is not asked.
    expect(Math.max(...times.slice(4))).toBeLessThan(300);
    expect(api.out().match(/Redis is failing/g)).toHaveLength(1); // once per outage, not once per request

    await redis.start(); // same port, empty: its scripts are gone, as after a real restart
    const scriptsBefore = redis.seen.SCRIPT ?? 0;
    const closed = await until(async () => {
      await get(api, '/api/questions', true);
      return /rate-limit store: closed/.test(api.out());
    }, 20_000); // the 5 s cooldown, then one trial
    expect(closed).toBe(true);
    const before = redis.seen.EVALSHA ?? 0;
    await get(api, '/api/questions', true);
    expect(redis.seen.EVALSHA ?? 0).toBeGreaterThan(before); // Redis is the counter again
    expect(redis.seen.SCRIPT ?? 0).toBeGreaterThan(scriptsBefore); // and the client reloaded the script after the restart
  }, 90_000);

  it('4. Redis gone and a small limit: the limit is still enforced (per process), not opened by the outage', async () => {
    await redis.stop(); // refused for the whole test, including at boot
    const small = await startApi(h, env({ RATE_LIMIT_API_PER_MIN: '5' }));
    try {
      const t0 = performance.now();
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) statuses.push((await get(small, '/api/questions', true)).status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(5);
      expect(performance.now() - t0).toBeLessThan(5000);
    } finally {
      await small.stop();
    }
  }, 60_000);
});
