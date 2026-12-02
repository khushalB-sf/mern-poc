/**
 * T-33: deadlocks. Two transactions each hold a lock the other wants: Postgres notices after about a second and kills one
 * (error 40P01). Nothing is corrupted, but a request dies, so the rule is: everything that takes several locks takes them
 * in ONE agreed order. Here that order is "active admins, by id" (users.ts, assertAnotherAdminRemains).
 *
 *   1. the hazard is real: the same two rows locked in opposite orders DO deadlock (this is what we are avoiding);
 *   2. the code is safe: a stampede of admin changes that all lock every active admin never deadlocks.
 * Test 2 was run with the ordering broken on purpose (see docs/201/T-33-concurrency-matrix.md) and goes red.
 */
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildWorld,
  cookieFor,
  ensureSession,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';
import { stampede } from './race.js';
import { testDatabaseUrl } from './testDb.js';

const db = makeDb();
const { app } = makeApp(db, {
  RATE_LIMIT_API_PER_MIN: '100000',
  RATE_LIMIT_OTHER_PER_MIN: '100000',
});
let world: World;
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});

describe('the hazard: opposite lock order deadlocks', () => {
  it('two transactions locking the same two rows in opposite orders: Postgres kills one with 40P01', async () => {
    const [one, two] = [world.users.admin.id, world.users.authorA.id];
    const a = new pg.Client({ connectionString: testDatabaseUrl() });
    const b = new pg.Client({ connectionString: testDatabaseUrl() });
    await Promise.all([a.connect(), b.connect()]);
    const lock = (c: pg.Client, id: string) =>
      c.query('SELECT 1 FROM app_user WHERE id = $1 FOR UPDATE', [id]);
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      await lock(a, one); // A holds 1
      await lock(b, two); // B holds 2
      const aWantsTwo = lock(a, two); // A waits for B
      await new Promise((r) => setTimeout(r, 100)); // let A queue up behind B before B asks for A's row
      const bWantsOne = lock(b, one); // B waits for A: a cycle
      const settled = await Promise.allSettled([aWantsTwo, bWantsOne]);
      const failed = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[];
      expect(failed).toHaveLength(1); // exactly one is the victim; the other then gets its lock
      expect((failed[0]!.reason as { code: string }).code).toBe('40P01');
    } finally {
      await a.query('ROLLBACK').catch(() => {});
      await b.query('ROLLBACK').catch(() => {});
      await Promise.all([a.end(), b.end()]);
    }
  });
});

describe('the code: every change that locks the admins locks them in id order, so none deadlock', () => {
  const ADMINS = `SELECT id FROM app_user WHERE role = 'ADMIN' AND active AND deleted_at IS NULL ORDER BY id FOR UPDATE`;

  it.each([[1], [2], [3], [4], [5]])(
    'round %i: five admins each change the next one at once; no 500, no deadlock, an admin remains',
    async () => {
      const admins = [world.users.admin];
      for (let i = 2; i <= 5; i++) {
        const u = await db.appUser.create({
          data: {
            email: `admin${i}@test.dev`,
            name: `admin${i}`,
            role: 'ADMIN',
            passwordHash: 'x',
          },
        });
        await ensureSession(db, u.id);
        admins.push(u);
      }
      // A ring: admin i acts on admin i+1. Each request locks every active admin (the survivor count).
      const changes: (() => PromiseLike<request.Response>)[] = admins.map((actor, i) => {
        const target = admins[(i + 1) % admins.length]!;
        return () =>
          i % 2 === 0
            ? request(app)
                .patch(`/api/admin/users/${target.id}`)
                .set('Cookie', cookieFor(actor.id))
                .send({ role: 'USER' })
            : request(app)
                .patch(`/api/admin/users/${target.id}`)
                .set('Cookie', cookieFor(actor.id))
                .send({ active: false });
      });
      const results = await stampede(ADMINS, changes);
      const statuses = results.map((r) => r.status);
      expect(
        statuses.filter((s) => s >= 500),
        JSON.stringify(results.map((r) => r.body)),
      ).toEqual([]);
      for (const r of results) expect([200, 409]).toContain(r.status); // done, or refused as LAST_ADMIN
      expect(
        await db.appUser.count({ where: { role: 'ADMIN', active: true, deletedAt: null } }),
      ).toBeGreaterThanOrEqual(1);
    },
  );
});
