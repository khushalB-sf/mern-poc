/**
 * T-32 phase 3a (deprecate): every use of an old name says so (a `Deprecation` header) and is counted, and the new names
 * stay silent. The header is also the detector the browser journeys use to prove the web app is off the old names.
 */
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { LEGACY_NAMES, legacyNamesUsed } from '../src/http/legacyNames.js';
import { buildWorld, cookieFor, makeApp, makeDb, resetDb, type World } from './helpers.js';

const db = makeDb();
let world: World;
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});

const TOKEN = 'metrics-token-for-this-test';
const call = (
  app: ReturnType<typeof makeApp>['app'],
  userId: string,
  method: 'get' | 'post' | 'put',
  path: string,
  body?: object,
) => request(app)[method](`/api${path}`).set('Cookie', cookieFor(userId)).send(body);

describe('which names count as deprecated', () => {
  const req = (path: string, query = {}, body: unknown = undefined) =>
    ({ path, query, body }) as never;
  it('detects the old paths, and only those', () => {
    for (const p of [
      '/clients',
      '/admin/clients',
      '/admin/clients/abc/impact',
      '/admin/users/abc/clients',
    ])
      expect(legacyNamesUsed(req(p)), p).toEqual(['path:/clients']);
    for (const p of [
      '/departments',
      '/admin/departments/x',
      '/admin/users/abc/departments',
      '/questions',
      '/tags',
    ])
      expect(legacyNamesUsed(req(p)), p).toEqual([]);
  });
  it('detects the old fields in the query and in the body, and nothing else', () => {
    expect(legacyNamesUsed(req('/questions', { clientId: 'x' }))).toEqual(['field:clientId']);
    expect(legacyNamesUsed(req('/questions', {}, { clientId: 'x' }))).toEqual(['field:clientId']);
    expect(legacyNamesUsed(req('/admin/users', {}, { clientIds: [] }))).toEqual([
      'field:clientIds',
    ]);
    expect(
      legacyNamesUsed(req('/questions', { departmentId: 'x' }, { departmentIds: [] })),
    ).toEqual([]);
  });
  it('can only ever name one of a fixed few (so the metric label stays low-cardinality)', () => {
    expect([...LEGACY_NAMES]).toEqual(['path:/clients', 'field:clientId', 'field:clientIds']);
  });
});

describe('over HTTP', () => {
  it('an old path, an old query field and an old body field each get a Deprecation header; the new names do not', async () => {
    const { app } = makeApp(db);
    const admin = world.users.admin.id;
    const cases: [string, Awaited<ReturnType<typeof call>>][] = [
      ['old path', await call(app, admin, 'get', '/clients')],
      ['old admin path', await call(app, admin, 'get', '/admin/clients')],
      ['old query field', await call(app, admin, 'get', `/questions?clientId=${world.acme.id}`)],
      [
        'old body field',
        await call(app, admin, 'put', `/admin/users/${world.users.plain.id}/departments`, {
          clientIds: [],
        }),
      ],
    ];
    for (const [label, res] of cases) {
      expect(res.headers.deprecation, label).toBe('true');
      expect(res.headers.link, label).toContain('rel="deprecation"');
    }
    const quiet = [
      await call(app, admin, 'get', '/departments'),
      await call(app, admin, 'get', '/admin/departments'),
      await call(app, admin, 'get', `/questions?departmentId=${world.acme.id}`),
      await call(app, admin, 'put', `/admin/users/${world.users.plain.id}/departments`, {
        departmentIds: [],
      }),
    ];
    for (const res of quiet) expect(res.headers.deprecation).toBeUndefined();
  });

  it('counts each use per name, which is how you know when it is safe to remove them', async () => {
    const { app } = makeApp(db, { METRICS_TOKEN: TOKEN });
    const admin = world.users.admin.id;
    await call(app, admin, 'get', '/clients');
    await call(app, admin, 'get', '/clients');
    await call(app, admin, 'get', `/questions?clientId=${world.acme.id}`);
    await call(app, admin, 'get', '/departments'); // the new name is not counted
    const text = (await request(app).get('/api/metrics').set('Authorization', `Bearer ${TOKEN}`))
      .text;
    expect(text).toContain('deprecated_name_requests_total{name="path:/clients"} 2');
    expect(text).toContain('deprecated_name_requests_total{name="field:clientId"} 1');
    expect(text).not.toContain('field:clientIds');
  });

  it('the OpenAPI document marks the old paths and fields deprecated, and the new ones not', async () => {
    const { app } = makeApp(db);
    const spec = (await request(app).get('/api/openapi.json')).body;
    expect(spec.paths['/clients'].get.deprecated).toBe(true);
    expect(spec.paths['/departments'].get.deprecated).toBeUndefined();
    expect(spec.paths['/admin/clients/{id}'].patch.deprecated).toBe(true);
    expect(spec.paths['/admin/departments/{id}'].patch.deprecated).toBeUndefined();
    const params = spec.paths['/questions'].get.parameters as {
      name: string;
      deprecated?: boolean;
    }[];
    expect(params.find((p) => p.name === 'clientId')?.deprecated).toBe(true);
    expect(params.find((p) => p.name === 'departmentId')?.deprecated).toBeUndefined();
    expect(spec.components.schemas.Question.properties.client.deprecated).toBe(true);
    expect(spec.components.schemas.AdminUser.properties.clients.deprecated).toBe(true);
  });
});
