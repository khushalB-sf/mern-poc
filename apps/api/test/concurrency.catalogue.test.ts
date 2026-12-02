/**
 * T-33: names (tags, technologies) and departments. These rules are "this name must be unique in its list" and "a
 * technology shared by several departments goes away only with the last one". The first is a check-then-write, so it
 * needs a lock; the second has no single row to lock, and its races end in states one admin could have reached alone.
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
import { race } from './race.js';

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

const admin = () => cookieFor(world.users.admin.id);
const audit = (type: string) => db.auditEvent.count({ where: { type: type as never } });
const lockTagRows = (...ids: string[]) =>
  `SELECT 1 FROM tag WHERE id IN (${ids.map((i) => `'${i}'`).join(',')}) FOR UPDATE`;
const lockCategory = (slug: string) =>
  `SELECT 1 FROM tag_category WHERE slug = '${slug}' FOR UPDATE`;

describe('two admins add the same name to a list', () => {
  it.each([[1], [2]])(
    'run %i: one tag is created, the other admin gets 409 TAG_EXISTS (never a 500)',
    async () => {
      const send = () =>
        request(app)
          .post('/api/admin/tag-categories/seniority/tags')
          .set('Cookie', admin())
          .send({ label: 'Principal' });
      const r = await race(lockCategory('seniority'), send, send);
      expect([r.first.status, r.second.status]).toEqual([201, 409]);
      expect(r.second.body.error.code).toBe('TAG_EXISTS');
      expect(await db.tag.count({ where: { label: 'Principal' } })).toBe(1);
      expect(await audit('TAG_CREATED')).toBe(1);
    },
  );
});

describe('two admins rename different tags to the same name', () => {
  it('the first rename wins; the second is 409 TAG_EXISTS; the list never holds two tags with one name', async () => {
    const mid = world.tags.get('seniority:mid')!;
    const senior = world.tags.get('seniority:senior')!;
    const rename = (id: string) => () =>
      request(app).patch(`/api/admin/tags/${id}`).set('Cookie', admin()).send({ label: 'Staff' });
    const r = await race(lockTagRows(mid, senior), rename(mid), rename(senior));
    expect([r.first.status, r.second.status]).toEqual([200, 409]);
    expect(r.second.body.error.code).toBe('TAG_EXISTS');
    expect(await db.tag.count({ where: { label: 'Staff' } })).toBe(1);
    expect(await audit('TAG_UPDATED')).toBe(1);
  });
});

describe('a technology is renamed while another department adds that name', () => {
  const rename = () =>
    request(app)
      .patch(`/api/admin/technologies/${world.tags.get('technology:nodejs')!}`)
      .set('Cookie', admin())
      .send({ label: 'Rust' });
  const add = () =>
    request(app)
      .post(`/api/admin/departments/${world.globex.id}/technologies`)
      .set('Cookie', admin())
      .send({ label: 'Rust' });
  const rust = () =>
    db.tag.findMany({
      where: { category: { slug: 'technology' }, label: { equals: 'Rust', mode: 'insensitive' } },
    });

  it('rename first: the add finds the renamed technology and links it (still one Rust)', async () => {
    const r = await race(lockCategory('technology'), rename, add);
    expect([r.first.status, r.second.status]).toEqual([200, 201]);
    expect(await rust()).toHaveLength(1);
  });

  it('add first: the rename is 409 TECHNOLOGY_EXISTS (still one Rust)', async () => {
    const r = await race(lockCategory('technology'), add, rename);
    expect([r.first.status, r.second.status]).toEqual([201, 409]);
    expect(r.second.body.error.code).toBe('TECHNOLOGY_EXISTS');
    expect(await rust()).toHaveLength(1);
  });

  it('two departments adding the same NEW technology at once: one tag, both linked', async () => {
    const send = (d: string) => () =>
      request(app)
        .post(`/api/admin/departments/${d}/technologies`)
        .set('Cookie', admin())
        .send({ label: 'Haskell' });
    const r = await race(lockCategory('technology'), send(world.acme.id), send(world.globex.id));
    expect([r.first.status, r.second.status]).toEqual([201, 201]);
    expect(await db.tag.count({ where: { label: 'Haskell' } })).toBe(1);
    expect(await db.departmentTag.count({ where: { tag: { label: 'Haskell' } } })).toBe(2);
  });
});

describe('two admins delete the same department', () => {
  it('one deletes it; the other is a 404; the log has one CLIENT_DELETED (the audit key keeps its old name)', async () => {
    const del = () =>
      request(app).delete(`/api/admin/departments/${world.acme.id}`).set('Cookie', admin());
    const r = await race(
      `SELECT 1 FROM department WHERE id = '${world.acme.id}' FOR UPDATE`,
      del,
      del,
    );
    expect([r.first.status, r.second.status]).toEqual([204, 404]);
    expect(await audit('CLIENT_DELETED')).toBe(1);
  });
});

describe('a department is renamed, deleted or restored by two admins at once', () => {
  const lock = () => `SELECT 1 FROM department WHERE id = '${world.acme.id}' FOR UPDATE`;
  const dept = () => db.department.findUniqueOrThrow({ where: { id: world.acme.id } });
  const rename = () =>
    request(app)
      .patch(`/api/admin/departments/${world.acme.id}`)
      .set('Cookie', admin())
      .send({ name: 'Acme Renamed' });
  const del = () =>
    request(app).delete(`/api/admin/departments/${world.acme.id}`).set('Cookie', admin());
  const restore = () =>
    request(app).post(`/api/admin/departments/${world.acme.id}/restore`).set('Cookie', admin());

  it('rename first: renamed, then deleted', async () => {
    const r = await race(lock(), rename, del);
    expect([r.first.status, r.second.status]).toEqual([200, 204]);
    expect((await dept()).name).toBe('Acme Renamed');
    expect((await dept()).deletedAt).not.toBeNull();
  });

  it('delete first: the rename is a 404, changes nothing and leaves no CLIENT_UPDATED', async () => {
    const r = await race(lock(), del, rename);
    expect([r.first.status, r.second.status]).toEqual([204, 404]);
    expect((await dept()).name).toBe('Acme');
    expect(await audit('CLIENT_UPDATED')).toBe(0);
  });

  it('two restores of a deleted department: one restores it, the other is a 404, the log has one CLIENT_RESTORED', async () => {
    await del().expect(204);
    const r = await race(lock(), restore, restore);
    expect([r.first.status, r.second.status]).toEqual([200, 404]);
    expect(await audit('CLIENT_RESTORED')).toBe(1);
    expect((await dept()).deletedAt).toBeNull();
  });
});

describe('a question is created in a department that is being deleted (an accepted window)', () => {
  const create = () =>
    request(app).post('/api/questions').set('Cookie', cookieFor(world.users.authorAcme.id)).send({
      text: 'A brand new Acme question about queues',
      departmentId: world.acme.id,
      tags: [],
    });
  const del = () =>
    request(app).delete(`/api/admin/departments/${world.acme.id}`).set('Cookie', admin());
  const lock = () => `SELECT 1 FROM department WHERE id = '${world.acme.id}' FOR UPDATE`;
  const listed = async () =>
    (await request(app).get('/api/questions?limit=50').set('Cookie', admin())).body.items.some(
      (i: { text: string }) => i.text.includes('brand new Acme'),
    );

  it.each([
    ['create first', () => race(lock(), create, del), [201, 204]],
    ['delete first', () => race(lock(), del, create), [204, 201]],
  ] as const)(
    '%s: both succeed, and either way the question is hidden with its department and comes back with it',
    async (_n, run, expected) => {
      const r = await run();
      expect([r.first.status, r.second.status]).toEqual(expected);
      expect(await listed()).toBe(false); // hidden, like every other question of a deleted department
      await request(app)
        .post(`/api/admin/departments/${world.acme.id}/restore`)
        .set('Cookie', admin())
        .expect(200);
      await db.question.updateMany({
        where: { text: { contains: 'brand new Acme' } },
        data: { status: 'APPROVED' },
      });
      expect(await listed()).toBe(true); // nothing was lost
    },
  );

  it('the same window with the question already approved and listed: the pair is also consistent', async () => {
    await addQuestion(db, world, {
      text: 'Existing Acme question about caches',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
    });
    expect((await del()).status).toBe(204);
    const seen = (await request(app).get('/api/questions?limit=50').set('Cookie', admin())).body
      .items;
    expect(seen.some((i: { text: string }) => i.text.includes('Existing Acme'))).toBe(false);
  });
});
