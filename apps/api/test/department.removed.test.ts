/**
 * T-32 phase 3b (contract): the old client names are GONE. These tests are the flip side of the phase 1 tests: what
 * used to be accepted is now refused, what used to be returned is no longer there, and the one thing that must keep its old
 * spelling (the append-only audit payload key) still has it.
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
});

describe('the old paths no longer exist', () => {
  it.each([
    ['get', '/clients'],
    ['get', '/admin/clients'],
    ['post', '/admin/clients'],
    ['get', '/admin/clients/00000000-0000-4000-8000-000000000000/impact'],
    ['put', '/admin/users/00000000-0000-4000-8000-000000000000/clients'],
  ] as const)('%s %s is a 404', async (method, path) => {
    const { app } = makeApp(db);
    const call = request(app)[method](`/api${path}`);
    const res = await call.set('Cookie', cookieFor(world.users.admin.id)).send({});
    expect(res.status).toBe(404);
  });

  it('the new paths answer', async () => {
    const { app } = makeApp(db);
    const admin = as(app, world.users.admin);
    for (const path of ['/departments', '/admin/departments'])
      expect((await admin.get(path)).status, path).toBe(200);
  });
});

describe('the old request fields are refused (unknown fields are a 400)', () => {
  it('on question search and create', async () => {
    const { app } = makeApp(db);
    const author = as(app, world.users.authorAcme);
    expect((await author.get(`/questions?clientId=${world.acme.id}`)).status).toBe(400);
    const res = await author.post('/questions', {
      text: 'An old-style create request',
      clientId: world.acme.id,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('clientId');
  });

  it('on the admin user list, create and grants', async () => {
    const { app } = makeApp(db);
    const admin = as(app, world.users.admin);
    expect((await admin.get(`/admin/users?clientId=${world.acme.id}`)).status).toBe(400);
    expect(
      (
        await admin.post('/admin/users', {
          email: 'x@test.dev',
          name: 'X',
          password: 'a-long-password',
          role: 'USER',
          clientIds: [],
        })
      ).status,
    ).toBe(400);
    expect(
      (await admin.put(`/admin/users/${world.users.plain.id}/departments`, { clientIds: [] }))
        .status,
    ).toBe(400);
  });

  it('the new fields do the same jobs', async () => {
    const { app } = makeApp(db);
    await addQuestion(db, world, {
      text: 'Acme only question one',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
      tags: ['technology:react'],
    });
    await addQuestion(db, world, {
      text: 'A global question',
      authorId: world.users.authorA.id,
      tags: ['technology:react'],
    });
    const admin = as(app, world.users.admin);
    expect((await admin.get(`/questions?departmentId=${world.acme.id}`)).body.items).toHaveLength(
      1,
    );
    const created = await admin.post('/admin/users', {
      email: 'ok@test.dev',
      name: 'Ok',
      password: 'a-long-password',
      role: 'REVIEWER',
      departmentIds: [world.acme.id],
    });
    expect(created.body.user.departments).toEqual([{ id: world.acme.id, name: 'Acme' }]);
  });
});

describe('the old response fields are gone', () => {
  it('questions, admin users and the admin department wrappers carry only the new names', async () => {
    const { app } = makeApp(db);
    const admin = as(app, world.users.admin);
    await addQuestion(db, world, {
      text: 'Acme only question one',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
      tags: ['technology:react'],
    });
    const list = await admin.get('/questions');
    expect(list.body.items[0]).toHaveProperty('department');
    expect(list.body.items[0]).not.toHaveProperty('client');
    const users = await admin.get('/admin/users');
    expect(users.body.items[0]).toHaveProperty('departments');
    expect(users.body.items[0]).not.toHaveProperty('clients');
    const created = await admin.post('/admin/departments', { name: 'Initech' });
    expect(created.body).toHaveProperty('department');
    expect(created.body).not.toHaveProperty('client');
  });

  it('the OpenAPI document no longer mentions /clients or clientId', async () => {
    const { app } = makeApp(db);
    const text = (await request(app).get('/api/openapi.json')).text;
    expect(text).not.toMatch(/\/clients|clientId|clientIds|"clients"|"client"/);
  });
});

describe('what is deliberately NOT renamed: the audit log (append-only)', () => {
  it('keeps writing the `clientId` payload key: old rows have it, so new rows must match', async () => {
    const { app } = makeApp(db);
    const created = await as(app, world.users.admin).post('/admin/departments', { name: 'Hooli' });
    const q = await as(app, world.users.authorAcme).post('/questions', {
      text: 'Audit key check question',
      departmentId: world.acme.id,
      tags: ['technology:react'],
    });
    expect(q.status).toBe(201);
    const payloads = (await db.auditEvent.findMany({ orderBy: { at: 'asc' } })).map(
      (e) => e.payload as Record<string, unknown>,
    );
    expect(payloads.some((p) => p.clientId === created.body.department.id)).toBe(true);
    expect(payloads.some((p) => p.clientId === world.acme.id)).toBe(true);
    expect(payloads.every((p) => !('departmentId' in p))).toBe(true);
  });
});
