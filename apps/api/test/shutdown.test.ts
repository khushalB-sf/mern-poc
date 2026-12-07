/**
 * T-41, subtask 4a: SIGTERM, tested on the real thing. The BUILT api runs as a child process (the way an orchestrator runs it), a request
 * is held in flight by a database lock, and the signal arrives while it waits.
 *
 * The in-flight request is made deterministic by the database, not by a sleep in the code: a second connection takes an ACCESS EXCLUSIVE
 * lock on the `tag` table, so `GET /api/tags` cannot finish until the test lets go.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWorld, cookieFor, makeDb, resetDb, testEnv, type World } from './helpers.js';
import { prepareHarness, startApi, type Api, type Harness } from './telemetry.harness.js';
import { testDatabaseUrl } from './testDb.js';

const db = makeDb();
let world: World;
let h: Harness;
beforeAll(async () => {
  h = prepareHarness();
  await resetDb(db);
  world = await buildWorld(db);
}, 180_000);
afterAll(async () => {
  h.cleanup();
  await db.$disconnect();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const start = () =>
  startApi(h, { ...testEnv, RATE_LIMIT_API_PER_MIN: '100000', RATE_LIMIT_OTHER_PER_MIN: '100000' });
const tags = (api: Api) =>
  fetch(`http://127.0.0.1:${api.port}/api/tags`, {
    headers: { cookie: cookieFor(world.users.authorAcme.id) },
  });

/** Holds `tag` locked until `release()`. */
async function lockTags() {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  await c.query('BEGIN');
  await c.query('LOCK TABLE tag IN ACCESS EXCLUSIVE MODE');
  return {
    release: async () => {
      await c.query('COMMIT');
      await c.end();
    },
  };
}

describe('SIGTERM', () => {
  it('lets the in-flight request finish, refuses new ones meanwhile, and exits 0', async () => {
    const api = await start();
    const lock = await lockTags();
    try {
      const inflight = tags(api); // waits for the lock
      await sleep(500);
      expect(api.alive()).toBe(true);

      api.signal('SIGTERM');
      await sleep(400);

      // Draining: the listener is closed, so a NEW connection is refused...
      await expect(fetch(`http://127.0.0.1:${api.port}/api/health/live`)).rejects.toThrow();
      // ...and the process is still there, waiting for the request that was already accepted.
      expect(api.alive()).toBe(true);

      await lock.release();
      const res = await inflight;
      expect(res.status).toBe(200); // finished, not cut off
      await res.json();

      expect(await api.waitExit(5000)).toBe(0);
      expect(api.out()).toMatch(/shutting down/);
    } finally {
      if (api.alive()) await api.stop();
    }
  }, 60_000);

  it('an idle keep-alive connection does not hold the shutdown up', async () => {
    const api = await start();
    try {
      // Node's fetch keeps this connection open and idle afterwards.
      expect((await fetch(`http://127.0.0.1:${api.port}/api/health/live`)).status).toBe(200);
      const t0 = performance.now();
      api.signal('SIGTERM');
      expect(await api.waitExit(5000)).toBe(0);
      expect(performance.now() - t0).toBeLessThan(2500);
    } finally {
      if (api.alive()) await api.stop();
    }
  }, 60_000);

  it('a request that never finishes cannot keep it alive past the hard stop (10 s, exit code 1)', async () => {
    const api = await start();
    const lock = await lockTags();
    try {
      const stuck = tags(api).catch(() => null); // never completes: the lock is not released
      await sleep(500);
      const t0 = performance.now();
      api.signal('SIGTERM');
      const code = await api.waitExit(14_000);
      const took = performance.now() - t0;
      expect(code).toBe(1); // forced, and visibly so: an orchestrator can tell it from a clean stop
      expect(took).toBeGreaterThan(9_000);
      expect(took).toBeLessThan(12_500);
      await stuck;
    } finally {
      await lock.release().catch(() => {});
      if (api.alive()) await api.stop();
    }
  }, 60_000);
});
