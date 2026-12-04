/**
 * T-43 subtask 3: personal data has a lifetime. The audit trail records ids, not emails and names (it can never forget, so it
 * must not be given what it would have to forget); a deleted user is restorable for 30 days and anonymised in place after that;
 * the housekeeping timer does the anonymising, safely, even if two API processes run it.
 */
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMaintenance } from '../src/maintenance.js';
import { verifyPassword } from '../src/modules/auth/password.js';
import { anonymiseDeletedUsers } from '../src/modules/admin/users.js';
import { bootstrapAdmin } from '../src/seed/bootstrap.js';
import {
  PASSWORD,
  addQuestion,
  buildWorld,
  cookieFor,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';

const db = makeDb();
const { app } = makeApp(db);
let world: World;
const DAY = 24 * 3600 * 1000;

beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

type Method = 'get' | 'post' | 'patch' | 'delete';
const adminCall = (method: Method, path: string, body?: object) => {
  const req = request(app)[method](`/api/admin${path}`);
  return req.set('Cookie', cookieFor(world.users.admin.id)).send(body);
};
/** Marks a user as deleted `days` ago without going through the route (the route would stamp "now"). */
const deletedDaysAgo = (id: string, days: number) =>
  db.appUser.update({
    where: { id },
    data: { deletedAt: new Date(Date.now() - days * DAY), active: false },
  });
const payloads = async (types: string[]) =>
  (
    await db.auditEvent.findMany({
      where: { type: { in: types as never[] } },
      orderBy: { at: 'asc' },
    })
  ).map((e) => ({ type: e.type, payload: e.payload as Record<string, unknown> }));

describe('the audit trail records ids, never an email or a name', () => {
  it('create, edit, delete and restore of a user write no email or name into any payload', async () => {
    const created = await adminCall('post', '/users', {
      email: 'New.Person@Test.dev',
      name: 'New Person',
      password: 'a-long-password',
      role: 'REVIEWER',
      departmentIds: [],
    }).expect(201);
    const id = created.body.user.id as string;
    await adminCall('patch', `/users/${id}`, {
      name: 'Renamed Person',
      email: 'renamed.person@test.dev',
      active: false,
    }).expect(200);
    await adminCall('delete', `/users/${id}`).expect(204);
    await adminCall('post', `/users/${id}/restore`).expect(200);

    const events = await payloads([
      'USER_CREATED',
      'USER_UPDATED',
      'USER_DELETED',
      'USER_RESTORED',
    ]);
    expect(events.map((e) => e.type)).toEqual([
      'USER_CREATED',
      'USER_UPDATED',
      'USER_DELETED',
      'USER_RESTORED',
    ]);
    const text = JSON.stringify(events);
    for (const personal of ['new.person', 'New Person', 'renamed.person', 'Renamed Person', '@']) {
      expect(text, personal).not.toContain(personal);
    }
  });

  it('what is kept is enough to investigate: the id, the role, which fields changed, and the active flag in full', async () => {
    const u = world.users.authorA;
    await adminCall('patch', `/users/${u.id}`, {
      name: 'Renamed Person',
      email: 'renamed.person@test.dev',
      active: false,
    }).expect(200);
    const [updated] = await payloads(['USER_UPDATED']);
    expect(updated!.payload).toEqual({
      userId: u.id,
      changes: { name: 'changed', email: 'changed', active: { from: true, to: false } },
      passwordReset: false,
    });
    await adminCall('delete', `/users/${u.id}`).expect(204);
    const [deleted] = await payloads(['USER_DELETED']);
    expect(deleted!.payload).toEqual({ userId: u.id, role: 'AUTHOR' });
  });

  it('the first admin is recorded by id too', async () => {
    await resetDb(db);
    await bootstrapAdmin(db, pino({ level: 'silent' }), {
      email: 'boss@example.com',
      password: 'correct-horse-battery-staple',
    });
    const [created] = await payloads(['USER_CREATED']);
    expect(JSON.stringify(created)).not.toContain('boss@example.com');
    expect(created!.payload).toMatchObject({ role: 'ADMIN', bootstrap: true });
  });
});

describe('anonymiseDeletedUsers', () => {
  it('a user deleted more than 30 days ago is anonymised in place; the row, their question and the trail stay', async () => {
    const u = world.users.authorA;
    const q = await addQuestion(db, world, {
      text: 'A question by someone who left',
      authorId: u.id,
    });
    await db.auditEvent.create({
      data: {
        type: 'QUESTION_CREATED',
        actorId: u.id,
        questionId: q.id,
        payload: { text: q.text },
      },
    });
    const audit = await db.auditEvent.count();
    await deletedDaysAgo(u.id, 31);

    expect(await anonymiseDeletedUsers(db)).toBe(1);

    const row = await db.appUser.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.email).toBe(`deleted-${u.id}@anonymised.invalid`);
    expect(row.name).toBe('Deleted user');
    expect(row.deletedAt).not.toBeNull();
    expect(await verifyPassword(row.passwordHash, PASSWORD)).toBe(false);
    expect(await db.auditEvent.count()).toBe(audit); // the trail was not touched (its trigger would have refused)
    const seen = await request(app)
      .get(`/api/questions/${q.id}`)
      .set('Cookie', cookieFor(world.users.reviewer.id))
      .expect(200);
    expect(seen.body.question.author.name).toBe('Deleted user');
  });

  it('a user deleted less than 30 days ago, a live user and everyone else are not touched', async () => {
    await deletedDaysAgo(world.users.authorA.id, 29);
    await db.appUser.update({ where: { id: world.users.authorB.id }, data: { active: false } });
    const before = await db.appUser.findMany({ orderBy: { id: 'asc' } });
    expect(await anonymiseDeletedUsers(db)).toBe(0);
    expect(await db.appUser.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('running it again changes nothing, and two runs at once anonymise each user once', async () => {
    await deletedDaysAgo(world.users.authorA.id, 40);
    await deletedDaysAgo(world.users.authorB.id, 40);
    const counts = await Promise.all([anonymiseDeletedUsers(db), anonymiseDeletedUsers(db)]);
    expect(counts[0]! + counts[1]!).toBe(2);
    const after = await db.appUser.findMany({ where: { deletedAt: { not: null } } });
    expect(after.map((r) => r.email).sort()).toEqual(
      [world.users.authorA.id, world.users.authorB.id]
        .map((id) => `deleted-${id}@anonymised.invalid`)
        .sort(),
    );
    expect(await anonymiseDeletedUsers(db)).toBe(0);
  });

  it('afterwards the old email is free again and the old password signs nobody in', async () => {
    const u = world.users.authorA;
    await deletedDaysAgo(u.id, 31);
    await anonymiseDeletedUsers(db);
    const login = (email: string, password: string) =>
      request(app).post('/api/auth/login').send({ email, password });
    expect((await login('authora@test.dev', PASSWORD)).status).toBe(401);
    await adminCall('post', '/users', {
      email: 'authora@test.dev',
      name: 'Someone New',
      password: 'a-long-password',
      role: 'USER',
      departmentIds: [],
    }).expect(201);
  });

  it('the housekeeping timer runs it (at start, then every six hours), not only the test', async () => {
    const u = world.users.authorA;
    await deletedDaysAgo(u.id, 31);
    const timer = startMaintenance(db, pino({ level: 'silent' }));
    try {
      await vi.waitFor(async () => {
        const row = await db.appUser.findUniqueOrThrow({ where: { id: u.id } });
        expect(row.email).toBe(`deleted-${u.id}@anonymised.invalid`);
      }, 5000);
    } finally {
      clearInterval(timer);
    }
  });
});

describe('restoring a deleted user', () => {
  it('after 30 days it is refused with a clear reason, even if the job has not run yet', async () => {
    const u = world.users.authorA;
    await deletedDaysAgo(u.id, 31);
    const res = await adminCall('post', `/users/${u.id}/restore`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RESTORE_WINDOW_PASSED');
    expect((await db.appUser.findUniqueOrThrow({ where: { id: u.id } })).deletedAt).not.toBeNull();
    expect(await db.auditEvent.count({ where: { type: 'USER_RESTORED' } })).toBe(0);
  });

  it('inside the window it still works', async () => {
    const u = world.users.authorA;
    await deletedDaysAgo(u.id, 29);
    await adminCall('post', `/users/${u.id}/restore`).expect(200);
  });
});
