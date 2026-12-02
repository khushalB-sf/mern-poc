/**
 * T-34 subtask 2: the route sweep, extended from "401 without a cookie" to "the wrong department learns nothing".
 * Every route declares an access class (src/policy/routes.ts); the sweeps below run over the classes, so a new
 * route is swept the moment it is declared, and cannot be added without declaring.
 */
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ROUTE_ACCESS } from '../src/policy/routes.js';
import {
  MANIFEST,
  addQuestion,
  buildWorld,
  cookieFor,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';

const db = makeDb();
const { app } = makeApp(db, { RATE_LIMIT_API_PER_MIN: '100000' });
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const RANDOM = '99999999-9999-4999-8999-999999999999';
type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
const key = (method: string, path: string) =>
  `${method.toUpperCase()} ${path
    .replaceAll('11111111-1111-4111-8111-111111111111', ':id')
    .replace('/tag-categories/seniority/', '/tag-categories/:slug/')}`;
const routesOf = (cls: string) =>
  Object.entries(ROUTE_ACCESS)
    .filter(([, c]) => c === cls)
    .map(([k]) => k.split(' ') as [string, string]);

describe('every route declares who may reach it', () => {
  it('the declarations and the route manifest list exactly the same routes', () => {
    const manifest = MANIFEST.map(([m, p]) => key(m, p)).sort();
    expect(Object.keys(ROUTE_ACCESS).sort()).toEqual(manifest);
  });

  it('"admin" is declared for exactly the routes under /api/admin', () => {
    for (const [k, cls] of Object.entries(ROUTE_ACCESS)) {
      expect(cls === 'admin', k).toBe(k.split(' ')[1]!.startsWith('/api/admin/'));
    }
  });
});

describe('department-item routes: another department gets the answer a missing row gets', () => {
  const U = (w: World) => w.users;
  const body = (method: string) =>
    method === 'PATCH'
      ? { text: 'A completely different sentence about garbage collection pauses' }
      : method === 'POST'
        ? { decision: 'APPROVED' }
        : undefined;

  // [who may NOT see it, which department the question is in]
  const cases = (w: World) =>
    [
      ...[U(w).plain, U(w).authorA, U(w).authorGlobex, U(w).reviewerNoGrant].map(
        (u) => [u, w.acme.id, `${u.name} vs acme`] as const,
      ),
      ...[U(w).plainAcme, U(w).authorAcme, U(w).reviewer].map(
        (u) => [u, w.globex.id, `${u.name} vs globex`] as const,
      ),
    ] as const;

  const snapshot = async (id: string) => ({
    question: JSON.stringify(
      await db.question.findUnique({ where: { id }, include: { tags: true } }),
    ),
    audit: await db.auditEvent.count(),
    notifications: await db.notification.count(),
  });

  const send = (u: { id: string }, method: string, path: string) => {
    const r = request(app)[method.toLowerCase() as Method](path).set('Cookie', cookieFor(u.id));
    return body(method) ? r.send(body(method)) : r;
  };
  const shape = (res: request.Response) => ({
    status: res.status,
    text: res.text,
    type: res.headers['content-type'],
    length: res.headers['content-length'],
  });

  it('there are item routes to sweep', () => {
    expect(routesOf('department-item').length).toBeGreaterThanOrEqual(5);
  });

  it.each(['PENDING', 'APPROVED', 'REJECTED'] as const)(
    'a %s question: byte-identical to "no such question", and nothing is written',
    async (status) => {
      for (const [user, departmentId, label] of cases(world)) {
        const q = await addQuestion(db, world, {
          text: `Secret ${status} ${label}`,
          authorId: world.users.authorAcme.id,
          departmentId,
          status,
        });
        for (const [method, route] of routesOf('department-item')) {
          const at = (id: string) => route.replace(':id', id);
          const before = await snapshot(q.id);
          const real = shape(await send(user, method, at(q.id)));
          const missing = shape(await send(user, method, at(RANDOM)));
          expect(real, `${label}: ${method} ${route}`).toEqual(missing);
          expect(real.status).toBe(404);
          expect(await snapshot(q.id), `${label}: ${method} ${route} wrote something`).toEqual(
            before,
          );
        }
      }
    },
  );

  it('a deleted question, and a question of a deleted department, answer like a missing one for EVERYONE (admin included)', async () => {
    const gone = await db.department.create({ data: { name: 'Gone', deletedAt: new Date() } });
    const deleted = await addQuestion(db, world, {
      text: 'Deleted question',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
    });
    await db.question.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
    const orphan = await addQuestion(db, world, {
      text: 'In a deleted department',
      authorId: world.users.authorAcme.id,
      departmentId: gone.id,
    });
    for (const q of [deleted, orphan]) {
      for (const user of [world.users.admin, world.users.authorAcme, world.users.reviewer]) {
        for (const [method, route] of routesOf('department-item')) {
          const real = shape(await send(user, method, route.replace(':id', q.id)));
          const missing = shape(await send(user, method, route.replace(':id', RANDOM)));
          expect(real, `${user.name} ${method} ${route}`).toEqual(missing);
        }
      }
    }
  });
});

describe('the leaks that are not in a path', () => {
  it('?departmentId= of a department you cannot see is the same empty answer as one that does not exist', async () => {
    await addQuestion(db, world, {
      text: 'Globex only',
      authorId: world.users.authorA.id,
      departmentId: world.globex.id,
    });
    for (const user of [
      world.users.plain,
      world.users.plainAcme,
      world.users.authorAcme,
      world.users.reviewer,
    ]) {
      const get = (id: string) =>
        request(app).get(`/api/questions?departmentId=${id}`).set('Cookie', cookieFor(user.id));
      const ungranted = await get(world.globex.id);
      const missing = await get(RANDOM);
      expect(ungranted.status, user.name).toBe(200);
      expect(ungranted.body, user.name).toEqual(missing.body);
      expect(ungranted.body.items).toEqual([]);
    }
  });

  it('creating in a department you cannot use is the same 404 as a missing one, and writes nothing', async () => {
    for (const user of [world.users.authorA, world.users.authorAcme, world.users.authorGlobex]) {
      const ungranted = user.id === world.users.authorGlobex.id ? world.acme.id : world.globex.id;
      const before = { audit: await db.auditEvent.count(), questions: await db.question.count() };
      const post = (departmentId: string) =>
        request(app)
          .post('/api/questions')
          .set('Cookie', cookieFor(user.id))
          .send({ text: `Probe ${departmentId} ${user.name}`, departmentId });
      const real = await post(ungranted);
      const missing = await post(RANDOM);
      expect(real.status, user.name).toBe(404);
      expect(real.text, user.name).toBe(missing.text);
      expect({ audit: await db.auditEvent.count(), questions: await db.question.count() }).toEqual(
        before,
      );
    }
  });

  it('the counters do not move when something happens in a department you cannot see', async () => {
    const watchers = [
      world.users.plain,
      world.users.plainAcme,
      world.users.authorGlobex,
      world.users.reviewerNoGrant,
    ];
    const summary = async (u: { id: string }) =>
      (await request(app).get('/api/questions/summary').set('Cookie', cookieFor(u.id))).body;
    const before = await Promise.all(watchers.map(summary));
    await addQuestion(db, world, {
      text: 'Pending in Acme',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
      status: 'PENDING',
    });
    // plainAcme and reviewerNoGrant/authorGlobex/plain must not see a change; plainAcme is granted Acme but is a USER (approved only).
    const after = await Promise.all(watchers.map(summary));
    expect(after).toEqual(before);
  });

  it('the department list and the technology picker show only what the caller is granted', async () => {
    const as = (u: { id: string }, path: string) =>
      request(app).get(path).set('Cookie', cookieFor(u.id));
    const names = (await as(world.users.authorGlobex, '/api/departments')).body.items.map(
      (d: { name: string }) => d.name,
    );
    expect(names).toEqual(['Globex']);
    const tags = (await as(world.users.authorGlobex, '/api/tags?for=filter')).body;
    const technology = tags.categories.find((c: { slug: string }) => c.slug === 'technology');
    expect(technology.tags.map((t: { value: string }) => t.value)).toEqual(['react']); // Node.js is Acme-only
  });

  it('the history of a question in another department is the missing-question 404', async () => {
    const q = await addQuestion(db, world, {
      text: 'Acme history',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
    });
    const get = (id: string) =>
      request(app)
        .get(`/api/questions/${id}/history`)
        .set('Cookie', cookieFor(world.users.authorGlobex.id));
    const real = await get(q.id);
    expect(real.status).toBe(404);
    expect(real.text).toBe((await get(RANDOM)).text);
  });
});
