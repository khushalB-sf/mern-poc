/**
 * T-33: what overlapping ADMIN requests on users leave behind. The promise is: there is always at least one active admin,
 * a deleted user never gains grants, and an email is never used twice.
 */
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
import { race } from './race.js';

const db = makeDb();
const { app } = makeApp(db, {
  RATE_LIMIT_API_PER_MIN: '100000',
  RATE_LIMIT_OTHER_PER_MIN: '100000',
});
let world: World;
let admin2: { id: string };
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  admin2 = await db.appUser.create({
    data: { email: 'admin2@test.dev', name: 'admin2', role: 'ADMIN', passwordHash: 'x' },
  });
  await ensureSession(db, admin2.id);
});

type Who = { id: string };
const ADMINS = `SELECT id FROM app_user WHERE role = 'ADMIN' AND active AND deleted_at IS NULL ORDER BY id FOR UPDATE`;
const userRow = (id: string) => `SELECT 1 FROM app_user WHERE id = '${id}' FOR UPDATE`;
const send =
  (as: Who, method: 'patch' | 'delete' | 'put' | 'post', path: string, body?: object) => () =>
    request(app)[method](`/api/admin${path}`).set('Cookie', cookieFor(as.id)).send(body);
const activeAdmins = () =>
  db.appUser.count({ where: { role: 'ADMIN', active: true, deletedAt: null } });
const audit = (type: string) => db.auditEvent.count({ where: { type: type as never } });

describe('the last active admin cannot be removed, even by two requests at once', () => {
  it.each([
    [
      'A deletes B, B deletes A',
      () => [
        send(world.users.admin, 'delete', `/users/${admin2.id}`),
        send(admin2, 'delete', `/users/${world.users.admin.id}`),
      ],
    ],
    [
      'A demotes B, B demotes A',
      () => [
        send(world.users.admin, 'patch', `/users/${admin2.id}`, { role: 'USER' }),
        send(admin2, 'patch', `/users/${world.users.admin.id}`, { role: 'USER' }),
      ],
    ],
    [
      'A deactivates B, B deletes A',
      () => [
        send(world.users.admin, 'patch', `/users/${admin2.id}`, { active: false }),
        send(admin2, 'delete', `/users/${world.users.admin.id}`),
      ],
    ],
  ] as const)(
    '%s: one succeeds, the other is LAST_ADMIN, one admin remains',
    async (_n, requests) => {
      const [first, second] = requests();
      const r = await race(ADMINS, first!, second!);
      expect(r.first.status).toBeLessThan(300);
      expect(r.second.status).toBe(409);
      expect(r.second.body.error.code).toBe('LAST_ADMIN');
      expect(await activeAdmins()).toBe(1);
    },
  );

  it('the same pair in the other order has the same outcome (whoever is first wins; the other is refused)', async () => {
    const r = await race(
      ADMINS,
      send(admin2, 'delete', `/users/${world.users.admin.id}`),
      send(world.users.admin, 'delete', `/users/${admin2.id}`),
    );
    expect(r.first.status).toBe(204);
    expect(r.second.status).toBe(409);
    expect(await activeAdmins()).toBe(1);
    expect(await audit('USER_DELETED')).toBe(1);
  });

  it('a third admin makes both removals legal: the guard counts survivors, it does not refuse by reflex', async () => {
    const admin3 = await db.appUser.create({
      data: { email: 'admin3@test.dev', name: 'admin3', role: 'ADMIN', passwordHash: 'x' },
    });
    await ensureSession(db, admin3.id);
    const r = await race(
      ADMINS,
      send(world.users.admin, 'delete', `/users/${admin2.id}`),
      send(admin3, 'delete', `/users/${world.users.admin.id}`),
    );
    expect([r.first.status, r.second.status]).toEqual([204, 204]);
    expect(await activeAdmins()).toBe(1);
  });
});

describe('a grant update meets a delete of the same user', () => {
  it('grants first: the grants are saved, then the user is deleted', async () => {
    const target = world.users.plain;
    const r = await race(
      userRow(target.id),
      send(world.users.admin, 'put', `/users/${target.id}/departments`, {
        departmentIds: [world.acme.id],
      }),
      send(world.users.admin, 'delete', `/users/${target.id}`),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 204]);
    expect(
      (await db.appUser.findUniqueOrThrow({ where: { id: target.id } })).deletedAt,
    ).not.toBeNull();
  });

  it('delete first: the grant update is refused (404) and NO grant is left on the deleted user', async () => {
    const target = world.users.plain;
    const r = await race(
      userRow(target.id),
      send(world.users.admin, 'delete', `/users/${target.id}`),
      send(world.users.admin, 'put', `/users/${target.id}/departments`, {
        departmentIds: [world.acme.id],
      }),
    );
    expect([r.first.status, r.second.status]).toEqual([204, 404]);
    expect(await db.departmentGrant.count({ where: { userId: target.id } })).toBe(0);
    expect(await audit('USER_CLIENTS_CHANGED')).toBe(0);
  });
});

describe('a request from an admin who is deleted at that moment', () => {
  it('already past sign-in, it still completes: sessions are revoked for the NEXT request (a known, accepted window)', async () => {
    const r = await race(
      ADMINS,
      send(world.users.admin, 'delete', `/users/${admin2.id}`),
      send(admin2, 'post', '/users', {
        email: 'made.by.deleted.admin@test.dev',
        name: 'Made',
        password: 'a-long-password',
        role: 'USER',
      }),
    );
    expect([r.first.status, r.second.status]).toEqual([204, 201]);
    // ...and the very next request from the deleted admin is refused
    expect(
      (await request(app).get('/api/admin/users').set('Cookie', cookieFor(admin2.id))).status,
    ).toBe(401);
  });
});

describe('two admins restore the same deleted user', () => {
  it('one restores it; the other is a 404; the log has one USER_RESTORED', async () => {
    const target = world.users.plain;
    await send(world.users.admin, 'delete', `/users/${target.id}`)();
    const restore = send(world.users.admin, 'post', `/users/${target.id}/restore`);
    const r = await race(userRow(target.id), restore, restore);
    expect([r.first.status < 300, r.second.status]).toEqual([true, 404]);
    expect(await audit('USER_RESTORED')).toBe(1);
  });
});

describe('two requests create the same email', () => {
  it('the unique index decides: one account, one 409 EMAIL_EXISTS (no check-then-insert race)', async () => {
    const body = {
      email: 'same@test.dev',
      name: 'Same',
      password: 'a-long-password',
      role: 'USER',
    };
    const results = await Promise.all([
      send(world.users.admin, 'post', '/users', body)(),
      send(admin2, 'post', '/users', body)(),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('EMAIL_EXISTS');
    expect(await db.appUser.count({ where: { email: 'same@test.dev' } })).toBe(1);
    expect(await audit('USER_CREATED')).toBe(1);
  });
});
