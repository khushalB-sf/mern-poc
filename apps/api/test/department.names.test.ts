/**
 * T-32 phase 1 (expand): the API answers to BOTH spellings of one concept. `department` is new, `client` is the
 * deprecated one. The older tests (which still say `client`) must keep passing untouched: that is the proof nothing broke.
 * These tests prove the new spelling works, that the two agree, that sending both is refused, and that the one
 * thing which must NOT be renamed (the append-only audit payload key) was not.
 */
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addQuestion,
  buildWorld,
  cookieFor,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';

const db = makeDb();
let world: World;
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});

type Who = { id: string };
const as = (app: ReturnType<typeof makeApp>['app'], u: Who) => ({
  get: (path: string) => request(app).get(`/api${path}`).set('Cookie', cookieFor(u.id)),
  post: (path: string, body: object) =>
    request(app).post(`/api${path}`).set('Cookie', cookieFor(u.id)).send(body),
  put: (path: string, body: object) =>
    request(app).put(`/api${path}`).set('Cookie', cookieFor(u.id)).send(body),
  patch: (path: string, body: object) =>
    request(app).patch(`/api${path}`).set('Cookie', cookieFor(u.id)).send(body),
});

describe('paths: /departments is the same resource as /clients', () => {
  it('lists the same departments under both paths', async () => {
    const { app } = makeApp(db);
    const admin = as(app, world.users.admin);
    const [old, neu] = [await admin.get('/clients'), await admin.get('/departments')];
    expect(neu.status).toBe(200);
    expect(neu.body).toEqual(old.body);
    expect(neu.body.items.map((d: { name: string }) => d.name)).toEqual(['Acme', 'Globex']);
  });

  it('shares ONE rate allowance: alternating between the two paths cannot double it', async () => {
    const { app } = makeApp(db, { RATE_LIMIT_OTHER_PER_MIN: '4' });
    const u = as(app, world.users.plainAcme);
    const statuses: number[] = [];
    for (const path of [
      '/clients',
      '/departments',
      '/clients',
      '/departments',
      '/clients',
      '/departments',
    ])
      statuses.push((await u.get(path)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
  });

  it('keeps the visibility rule: you only see departments you are granted, under either name', async () => {
    const { app } = makeApp(db);
    const u = as(app, world.users.plainAcme);
    for (const path of ['/clients', '/departments'])
      expect((await u.get(path)).body.items.map((d: { name: string }) => d.name)).toEqual(['Acme']);
  });
});

describe('questions: departmentId and clientId mean the same thing', () => {
  it('filters by either name, gets identical results, and refuses both', async () => {
    const { app } = makeApp(db);
    await addQuestion(db, world, {
      text: 'Acme only question one',
      authorId: world.users.authorAcme.id,
      clientId: world.acme.id,
      tags: ['technology:react'],
    });
    await addQuestion(db, world, {
      text: 'A global question',
      authorId: world.users.authorA.id,
      tags: ['technology:react'],
    });
    const admin = as(app, world.users.admin);
    const a = await admin.get(`/questions?departmentId=${world.acme.id}`);
    const b = await admin.get(`/questions?clientId=${world.acme.id}`);
    expect(a.status).toBe(200);
    expect(a.body.items).toHaveLength(1);
    expect(b.body).toEqual(a.body);

    const both = await admin.get(
      `/questions?departmentId=${world.acme.id}&clientId=${world.acme.id}`,
    );
    expect(both.status).toBe(400);
    expect(JSON.stringify(both.body)).toContain('departmentId');
  });

  it('creates with either name; the response carries both spellings of the same value', async () => {
    const { app } = makeApp(db);
    const author = as(app, world.users.authorAcme);
    for (const key of ['departmentId', 'clientId']) {
      const res = await author.post('/questions', {
        text: {
          departmentId: 'Why do kangaroos hop instead of walking on all fours?',
          clientId: 'Explain how the zebra crossing sensor reads pedestrians at night.',
        }[key]!,
        tags: ['technology:react'],
        [key]: world.acme.id,
      });
      expect(res.status, key).toBe(201);
      expect(res.body.question.department).toEqual({ id: world.acme.id, name: 'Acme' });
      expect(res.body.question.client).toEqual(res.body.question.department);
    }
    const global = await author.post('/questions', {
      text: 'No department at all here',
      tags: ['technology:react'],
    });
    expect(global.body.question.department).toBeNull();
    expect(global.body.question.client).toBeNull();
  });

  it('refuses both names on create, and reports the error on the key that was sent', async () => {
    const { app } = makeApp(db);
    const res = await as(app, world.users.authorAcme).post('/questions', {
      text: 'Sent with both names',
      departmentId: world.acme.id,
      clientId: world.acme.id,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/departmentId/);
  });

  it('a department you are not granted is the same "not found" under either name (no existence oracle)', async () => {
    const { app } = makeApp(db);
    const author = as(app, world.users.authorAcme);
    const bodies = [];
    for (const key of ['departmentId', 'clientId'])
      bodies.push(
        await author.post('/questions', { text: `Not granted ${key}`, [key]: world.globex.id }),
      );
    expect(bodies.map((r) => r.status)).toEqual([404, 404]);
  });
});

describe('admin: users and departments', () => {
  it('an admin user carries `departments` and the deprecated `clients`, with the same value', async () => {
    const { app } = makeApp(db);
    const res = await as(app, world.users.admin).get('/admin/users');
    const row = res.body.items.find((u: { email: string }) => u.email === 'plainacme@test.dev');
    expect(row.departments).toEqual([{ id: world.acme.id, name: 'Acme' }]);
    expect(row.clients).toEqual(row.departments);
    const filtered = await as(app, world.users.admin).get(
      `/admin/users?departmentId=${world.acme.id}`,
    );
    const legacy = await as(app, world.users.admin).get(`/admin/users?clientId=${world.acme.id}`);
    expect(filtered.body).toEqual(legacy.body);
    expect(
      (
        await as(app, world.users.admin).get(
          `/admin/users?departmentId=${world.acme.id}&clientId=${world.acme.id}`,
        )
      ).status,
    ).toBe(400);
  });

  it('sets grants through /departments with departmentIds, or through /clients with clientIds; neither or both is a 400', async () => {
    const { app } = makeApp(db);
    const admin = as(app, world.users.admin);
    const id = world.users.plain.id;
    const viaNew = await admin.put(`/admin/users/${id}/departments`, {
      departmentIds: [world.acme.id],
    });
    expect(viaNew.status).toBe(200);
    expect(viaNew.body.user.departments).toHaveLength(1);
    const viaOld = await admin.put(`/admin/users/${id}/clients`, { clientIds: [world.globex.id] });
    expect(viaOld.body.user.departments).toEqual([{ id: world.globex.id, name: 'Globex' }]);
    // an empty list is a real request (remove every grant), and "nothing sent" is not
    expect(
      (await admin.put(`/admin/users/${id}/departments`, { departmentIds: [] })).body.user
        .departments,
    ).toEqual([]);
    expect((await admin.put(`/admin/users/${id}/departments`, {})).status).toBe(400);
    expect(
      (await admin.put(`/admin/users/${id}/departments`, { departmentIds: [], clientIds: [] }))
        .status,
    ).toBe(400);
  });

  it('creates a user with either departmentIds or clientIds', async () => {
    const { app } = makeApp(db);
    const admin = as(app, world.users.admin);
    for (const [i, key] of ['departmentIds', 'clientIds'].entries()) {
      const res = await admin.post('/admin/users', {
        email: `new${i}@test.dev`,
        name: 'New Person',
        password: 'a-long-password',
        role: 'REVIEWER',
        [key]: [world.acme.id],
      });
      expect(res.status, key).toBe(201);
      expect(res.body.user.departments).toHaveLength(1);
    }
    const none = await admin.post('/admin/users', {
      email: 'none@test.dev',
      name: 'None',
      password: 'a-long-password',
      role: 'USER',
    });
    expect(none.body.user.departments).toEqual([]);
  });

  it('manages a department through /admin/departments or /admin/clients; the wrapper carries both keys', async () => {
    const { app } = makeApp(db);
    const admin = as(app, world.users.admin);
    const created = await admin.post('/admin/departments', { name: 'Initech' });
    expect(created.status).toBe(201);
    expect(created.body.client).toEqual(created.body.department);
    const id = created.body.department.id;
    const renamed = await admin.patch(`/admin/clients/${id}`, { name: 'Initech Ltd' });
    expect(renamed.body.department.name).toBe('Initech Ltd');
    expect((await admin.get(`/admin/departments/${id}/impact`)).status).toBe(200);
    expect((await admin.get(`/admin/clients/${id}/impact`)).status).toBe(200);
    expect((await admin.get(`/admin/departments/${id}/technologies`)).status).toBe(200);
  });
});

describe('what is deliberately NOT renamed: the audit log (append-only)', () => {
  it('keeps writing the `clientId` payload key, whichever spelling the caller used', async () => {
    const { app } = makeApp(db);
    const created = await as(app, world.users.admin).post('/admin/departments', { name: 'Hooli' });
    const q = await as(app, world.users.authorAcme).post('/questions', {
      text: 'Audit key check question',
      departmentId: world.acme.id,
      tags: ['technology:react'],
    });
    expect(q.status).toBe(201);
    const events = await db.auditEvent.findMany({ orderBy: { at: 'asc' } });
    const payloads = events.map((e) => e.payload as Record<string, unknown>);
    expect(payloads.some((p) => p.clientId === created.body.department.id)).toBe(true);
    expect(payloads.some((p) => p.clientId === world.acme.id)).toBe(true);
    expect(payloads.every((p) => !('departmentId' in p))).toBe(true);
  });
});
