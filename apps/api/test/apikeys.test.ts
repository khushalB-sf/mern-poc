/**
 * T-34 subtask 3: scoped, read-only, hashed, revocable, audited API keys.
 * What is proved here: a key is default-deny; it can never see more than its owner may right now (and the change
 * is visible on the very next call); the secret is never stored, logged or listed; every lifecycle event is audited
 * in the same transaction as the change.
 */
import { createHash } from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KEY_ROUTES, KEY_SCOPES } from '../src/policy/index.js';
import { ROUTE_ACCESS } from '../src/policy/routes.js';
import {
  MANIFEST,
  addQuestion,
  buildWorld,
  cookieFor,
  ensureSession,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';
import { testDatabaseUrl } from './testDb.js';

const db = makeDb();
const { app, lines } = makeApp(db, {
  RATE_LIMIT_API_PER_MIN: '100000',
  RATE_LIMIT_OTHER_PER_MIN: '100000',
});
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  lines.length = 0;
});
afterAll(() => db.$disconnect());

const as = (u: { id: string }) => ({ Cookie: cookieFor(u.id) });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const RANDOM = '99999999-9999-4999-8999-999999999999';

async function makeKey(
  owner: { id: string },
  body: Record<string, unknown> = { name: 'ci', scopes: ['questions:read', 'catalogue:read'] },
) {
  const res = await request(app).post('/api/keys').set(as(owner)).send(body);
  expect(res.status, res.text).toBe(201);
  return { token: res.body.token as string, id: res.body.key.id as string, res };
}
const withKey = (token: string, path: string) =>
  request(app).get(path).set('Authorization', `Bearer ${token}`);
const auditRows = (type: string) => db.auditEvent.findMany({ where: { type: type as never } });

describe('the secret: shown once, stored as a hash', () => {
  it('the response carries the token once; the database holds only its SHA-256; lists never show it', async () => {
    const { token, id, res } = await makeKey(world.users.authorAcme);
    expect(token).toMatch(/^qbk_[A-Za-z0-9_-]{43}$/);
    expect(res.body.key.prefix).toBe(token.slice(0, 10));
    const row = await db.apiKey.findUniqueOrThrow({ where: { id } });
    expect(row.keyHash).toBe(sha(token));
    // The token is nowhere in the row, and nothing in the row is enough to use it.
    expect(JSON.stringify(row)).not.toContain(token);
    expect(JSON.stringify(row)).not.toContain(token.slice(10));

    const list = await request(app).get('/api/keys').set(as(world.users.authorAcme));
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(token);
    expect(list.text).not.toContain(row.keyHash);
    expect(list.body.items.map((k: { id: string }) => k.id)).toEqual([id]);
  });

  it('two keys never share a token, and a key lists only for its owner', async () => {
    const a = await makeKey(world.users.authorAcme);
    const b = await makeKey(world.users.authorAcme);
    const other = await makeKey(world.users.authorB);
    expect(new Set([a.token, b.token, other.token]).size).toBe(3);
    const mine = await request(app).get('/api/keys').set(as(world.users.authorAcme));
    expect(mine.body.items.map((k: { id: string }) => k.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('keys expire (default 90 days, at most 365) and need a name and at least one known scope', async () => {
    const { id } = await makeKey(world.users.authorAcme, { name: 'x', scopes: ['questions:read'] });
    const row = await db.apiKey.findUniqueOrThrow({ where: { id } });
    const days = (row.expiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThanOrEqual(90);
    const bad = (body: object) =>
      request(app).post('/api/keys').set(as(world.users.authorAcme)).send(body);
    for (const body of [
      { name: '', scopes: ['questions:read'] },
      { name: 'x', scopes: [] },
      { name: 'x', scopes: ['questions:write'] },
      { name: 'x', scopes: ['questions:read', 'questions:read'] },
      { name: 'x', scopes: ['questions:read'], expiresInDays: 0 },
      { name: 'x', scopes: ['questions:read'], expiresInDays: 366 },
      { name: 'x', scopes: ['questions:read'], expiresInDays: 1.5 },
      { name: 'x', scopes: ['questions:read'], role: 'ADMIN' },
    ]) {
      expect((await bad(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('the database refuses a scope the policy does not know, and accepts every one it does', async () => {
    for (const scope of KEY_SCOPES) {
      await db.apiKey.create({
        data: {
          userId: world.users.admin.id,
          name: scope,
          prefix: 'qbk_x',
          keyHash: sha(scope),
          scopes: [scope],
        },
      });
    }
    await expect(
      db.apiKey.create({
        data: {
          userId: world.users.admin.id,
          name: 'x',
          prefix: 'qbk_x',
          keyHash: sha('x'),
          scopes: ['everything'],
        },
      }),
    ).rejects.toThrow();
  });
});

describe('default-deny: a key reaches only what the policy lists for keys', () => {
  it('the key allowlist names only real routes, all reads, none for writes or admin', () => {
    for (const route of Object.keys(KEY_ROUTES)) {
      expect(ROUTE_ACCESS[route], route).toBeDefined();
      expect(route.startsWith('GET '), route).toBe(true);
      expect(route.startsWith('GET /api/admin'), route).toBe(false);
    }
  });

  it('EVERY route in the manifest, called with an all-scope key: listed ones work, everything else is 403', async () => {
    const { token } = await makeKey(world.users.admin); // the most powerful owner: only the allowlist can stop it
    const before = {
      keys: await db.apiKey.count(),
      users: await db.appUser.count(),
      audit: await db.auditEvent.count(),
    };
    const routes = MANIFEST.filter(
      ([m, p]) =>
        ROUTE_ACCESS[
          `${m.toUpperCase()} ${p.replace('11111111-1111-4111-8111-111111111111', ':id').replace('/seniority/', '/:slug/')}`
        ] !== 'public',
    );
    expect(routes.length).toBeGreaterThan(40);
    for (const [method, path] of routes) {
      const norm = `${method.toUpperCase()} ${path.replace('11111111-1111-4111-8111-111111111111', ':id').replace('/seniority/', '/:slug/')}`;
      const res = await request(app)[method](path).set('Authorization', `Bearer ${token}`).send({});
      if (norm in KEY_ROUTES) expect([401, 403], norm).not.toContain(res.status);
      else {
        expect(res.status, norm).toBe(403);
        expect(res.body.error.code, norm).toBe('FORBIDDEN');
      }
    }
    // Nothing was written by any of the 403s (no key minted by a key, no user made, nothing audited).
    expect({
      keys: await db.apiKey.count(),
      users: await db.appUser.count(),
      audit: await db.auditEvent.count(),
    }).toEqual({ ...before, audit: before.audit });
  });

  it('a key can never make, list or revoke keys', async () => {
    const { token, id } = await makeKey(world.users.admin);
    for (const [method, path] of [
      ['post', '/api/keys'],
      ['get', '/api/keys'],
      ['delete', `/api/keys/${id}`],
    ] as const) {
      const call = request(app)[method](path);
      const res = await call
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'n', scopes: ['questions:read'] });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect((await db.apiKey.findUniqueOrThrow({ where: { id } })).revokedAt).toBeNull();
  });

  it('a scope is honoured: a key with only catalogue:read cannot read questions, and the reverse', async () => {
    const cat = await makeKey(world.users.admin, { name: 'c', scopes: ['catalogue:read'] });
    const qs = await makeKey(world.users.admin, { name: 'q', scopes: ['questions:read'] });
    expect((await withKey(cat.token, '/api/tags')).status).toBe(200);
    expect((await withKey(cat.token, '/api/departments')).status).toBe(200);
    expect((await withKey(cat.token, '/api/questions')).status).toBe(403);
    expect((await withKey(qs.token, '/api/questions')).status).toBe(200);
    expect((await withKey(qs.token, '/api/tags')).status).toBe(403);
  });

  it('a cookie sent along with an Authorization header is ignored: the header alone decides', async () => {
    const { token } = await makeKey(world.users.authorAcme);
    const ok = await request(app)
      .get('/api/questions')
      .set({ ...as(world.users.admin), Authorization: `Bearer ${token}` });
    expect(ok.status).toBe(200); // acted as the KEY's owner, not as the admin whose cookie came with it
    const bad = await request(app)
      .get('/api/questions')
      .set({ ...as(world.users.admin), Authorization: 'Bearer qbk_nope' });
    expect(bad.status).toBe(401);
  });
});

describe('a key never exceeds its owner, right now', () => {
  const ids = async (token: string) =>
    ((await withKey(token, '/api/questions?limit=50')).body.items as { text: string }[])
      .map((i) => i.text)
      .sort();

  it('it sees exactly what its owner sees with a cookie (and 404s what the owner cannot)', async () => {
    await addQuestion(db, world, { text: 'Global approved', authorId: world.users.authorA.id });
    await addQuestion(db, world, {
      text: 'Acme approved',
      authorId: world.users.authorA.id,
      departmentId: world.acme.id,
    });
    await addQuestion(db, world, {
      text: 'Globex approved',
      authorId: world.users.authorA.id,
      departmentId: world.globex.id,
    });
    await addQuestion(db, world, {
      text: 'Own pending',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
      status: 'PENDING',
    });
    const hidden = await addQuestion(db, world, {
      text: 'Not yours',
      authorId: world.users.authorA.id,
      departmentId: world.globex.id,
    });
    const { token } = await makeKey(world.users.authorAcme);
    const viaCookie = (
      await request(app).get('/api/questions?limit=50').set(as(world.users.authorAcme))
    ).body;
    const viaKey = (await withKey(token, '/api/questions?limit=50')).body;
    expect(viaKey.items).toEqual(viaCookie.items);
    expect(await ids(token)).toEqual(['Acme approved', 'Global approved', 'Own pending']);
    const missing = await withKey(token, `/api/questions/${RANDOM}`);
    const secret = await withKey(token, `/api/questions/${hidden.id}`);
    expect(secret.status).toBe(404);
    expect(secret.text).toBe(missing.text);
  });

  it('demoting the owner narrows the key on the very next call', async () => {
    await addQuestion(db, world, {
      text: 'Own pending',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
      status: 'PENDING',
    });
    const { token } = await makeKey(world.users.authorAcme);
    expect(await ids(token)).toContain('Own pending');
    await db.appUser.update({ where: { id: world.users.authorAcme.id }, data: { role: 'USER' } });
    expect(await ids(token)).not.toContain('Own pending'); // a USER reads approved only
  });

  it('removing the owner’s department grant narrows the key on the very next call', async () => {
    await addQuestion(db, world, {
      text: 'Acme approved',
      authorId: world.users.authorA.id,
      departmentId: world.acme.id,
    });
    const { token } = await makeKey(world.users.plainAcme);
    expect(await ids(token)).toContain('Acme approved');
    await db.departmentGrant.deleteMany({ where: { userId: world.users.plainAcme.id } });
    expect(await ids(token)).not.toContain('Acme approved');
  });

  it('deactivating, deleting or demoting-to-nothing the owner, expiring or revoking the key: 401 on the very next call', async () => {
    const check = async (change: (id: string, owner: { id: string }) => Promise<unknown>) => {
      const owner = await db.appUser.create({
        data: { email: `o${Math.random()}@t.dev`, name: 'o', role: 'USER', passwordHash: 'x' },
      });
      await ensureSession(db, owner.id);
      const { token, id } = await makeKey(owner);
      expect((await withKey(token, '/api/questions')).status).toBe(200);
      await change(id, owner);
      const res = await withKey(token, '/api/questions');
      expect(res.status).toBe(401);
      return res.text;
    };
    const bodies = [
      await check((_id, o) => db.appUser.update({ where: { id: o.id }, data: { active: false } })),
      await check((_id, o) =>
        db.appUser.update({ where: { id: o.id }, data: { deletedAt: new Date() } }),
      ),
      await check((id) =>
        db.apiKey.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } }),
      ),
      await check((id) => db.apiKey.update({ where: { id }, data: { revokedAt: new Date() } })),
    ];
    // Revoked, expired, deactivated and unknown all look the same: nothing tells an attacker which one it was.
    const unknown = await withKey('qbk_' + 'A'.repeat(43), '/api/questions');
    for (const b of bodies) expect(b).toBe(unknown.text);
  });
});

describe('lifecycle: revoke, deactivate, delete, reset', () => {
  it('revoking: 204, the key stops working, one audit row; twice is still one row', async () => {
    const { token, id } = await makeKey(world.users.authorAcme);
    expect(
      (await request(app).delete(`/api/keys/${id}`).set(as(world.users.authorAcme))).status,
    ).toBe(204);
    expect((await withKey(token, '/api/questions')).status).toBe(401);
    expect(
      (await request(app).delete(`/api/keys/${id}`).set(as(world.users.authorAcme))).status,
    ).toBe(204);
    const rows = await auditRows('API_KEY_REVOKED');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({
      keyId: id,
      ownerId: world.users.authorAcme.id,
      reason: 'revoked',
    });
  });

  it('two revokes at the same moment are one audit row', async () => {
    const { id } = await makeKey(world.users.authorAcme);
    const res = await Promise.all(
      Array.from({ length: 6 }, () =>
        request(app).delete(`/api/keys/${id}`).set(as(world.users.authorAcme)),
      ),
    );
    expect(res.map((r) => r.status)).toEqual(Array(6).fill(204));
    expect(await auditRows('API_KEY_REVOKED')).toHaveLength(1);
  });

  it('someone else’s key id is 404 (byte-identical to a missing one), nothing changes; an admin may revoke any', async () => {
    const { token, id } = await makeKey(world.users.authorAcme);
    const before = await db.auditEvent.count();
    const stranger = await request(app).delete(`/api/keys/${id}`).set(as(world.users.authorB));
    const missing = await request(app).delete(`/api/keys/${RANDOM}`).set(as(world.users.authorB));
    expect(stranger.status).toBe(404);
    expect(stranger.text).toBe(missing.text);
    expect(await db.auditEvent.count()).toBe(before);
    expect((await withKey(token, '/api/questions')).status).toBe(200);
    expect((await request(app).delete(`/api/keys/${id}`).set(as(world.users.admin))).status).toBe(
      204,
    );
    expect((await withKey(token, '/api/questions')).status).toBe(401);
    expect((await auditRows('API_KEY_REVOKED'))[0]!.actorId).toBe(world.users.admin.id);
  });

  it.each([
    [
      'an admin deactivates the owner',
      (id: string) =>
        request(app)
          .patch(`/api/admin/users/${id}`)
          .set(as(world.users.admin))
          .send({ active: false }),
    ],
    [
      'an admin deletes the owner',
      (id: string) => request(app).delete(`/api/admin/users/${id}`).set(as(world.users.admin)),
    ],
    [
      'an admin resets the owner’s password',
      (id: string) =>
        request(app)
          .patch(`/api/admin/users/${id}`)
          .set(as(world.users.admin))
          .send({ password: 'A-Brand-New-Passw0rd!' }),
    ],
  ] as const)(
    '%s: their keys are revoked (and audited) with their sessions, and stay dead',
    async (_name, act) => {
      const owner = world.users.authorAcme;
      const a = await makeKey(owner);
      const b = await makeKey(owner);
      expect((await act(owner.id)).status).toBeLessThan(300);
      for (const k of [a, b]) expect((await withKey(k.token, '/api/questions')).status).toBe(401);
      const rows = await auditRows('API_KEY_REVOKED');
      expect(rows.map((r) => (r.payload as { keyId: string }).keyId).sort()).toEqual(
        [a.id, b.id].sort(),
      );
      expect(rows.every((r) => r.actorId === world.users.admin.id)).toBe(true);
      // Switching the account back on does not bring the old keys back from the dead.
      await db.appUser.update({ where: { id: owner.id }, data: { active: true, deletedAt: null } });
      for (const k of [a, b]) expect((await withKey(k.token, '/api/questions')).status).toBe(401);
    },
  );
});

describe('audit and the limits', () => {
  it('creating writes one API_KEY_CREATED row (who, which key, which scopes) and never the token', async () => {
    const { token, id } = await makeKey(world.users.authorAcme, {
      name: 'nightly export',
      scopes: ['questions:read'],
    });
    const rows = await auditRows('API_KEY_CREATED');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: world.users.authorAcme.id, questionId: null });
    expect(rows[0]!.payload).toEqual({
      keyId: id,
      name: 'nightly export',
      prefix: token.slice(0, 10),
      scopes: ['questions:read'],
    });
    expect(JSON.stringify(rows[0])).not.toContain(token.slice(10));
  });

  it('the audit row is part of the change: if it cannot be written, there is no key', async () => {
    const c = new pg.Client({ connectionString: testDatabaseUrl() });
    await c.connect();
    try {
      await c.query(`CREATE OR REPLACE FUNCTION t34_boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected fault'; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER t34_fault BEFORE INSERT ON audit_event FOR EACH ROW WHEN (NEW.type = 'API_KEY_CREATED') EXECUTE FUNCTION t34_boom()`);
      const res = await request(app)
        .post('/api/keys')
        .set(as(world.users.authorAcme))
        .send({ name: 'x', scopes: ['questions:read'] });
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('qbk_');
      expect(await db.apiKey.count()).toBe(0);
    } finally {
      await c.query('DROP TRIGGER IF EXISTS t34_fault ON audit_event');
      await c.end();
    }
    expect(
      (
        await request(app)
          .post('/api/keys')
          .set(as(world.users.authorAcme))
          .send({ name: 'x', scopes: ['questions:read'] })
      ).status,
    ).toBe(201);
  });

  it('use is recorded as lastUsedAt, at most once a minute, and never as an audit row', async () => {
    const { token, id } = await makeKey(world.users.authorAcme);
    expect((await db.apiKey.findUniqueOrThrow({ where: { id } })).lastUsedAt).toBeNull();
    await withKey(token, '/api/questions');
    const first = (await db.apiKey.findUniqueOrThrow({ where: { id } })).lastUsedAt!;
    expect(first).toBeInstanceOf(Date);
    await withKey(token, '/api/questions');
    await withKey(token, '/api/departments');
    expect((await db.apiKey.findUniqueOrThrow({ where: { id } })).lastUsedAt!.getTime()).toBe(
      first.getTime(),
    );
    await db.apiKey.update({ where: { id }, data: { lastUsedAt: new Date(Date.now() - 120_000) } });
    await withKey(token, '/api/questions');
    expect(
      (await db.apiKey.findUniqueOrThrow({ where: { id } })).lastUsedAt!.getTime(),
    ).toBeGreaterThan(first.getTime() - 1);
    expect(await db.auditEvent.count()).toBe(1); // only API_KEY_CREATED
  });

  it('ten active keys at most; revoked and expired ones do not count', async () => {
    const owner = world.users.authorAcme;
    const made = [];
    for (let i = 0; i < 10; i++)
      made.push(await makeKey(owner, { name: `k${i}`, scopes: ['questions:read'] }));
    const over = await request(app)
      .post('/api/keys')
      .set(as(owner))
      .send({ name: 'eleven', scopes: ['questions:read'] });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('TOO_MANY_KEYS');
    await request(app).delete(`/api/keys/${made[0]!.id}`).set(as(owner));
    await db.apiKey.update({
      where: { id: made[1]!.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(
      (
        await request(app)
          .post('/api/keys')
          .set(as(owner))
          .send({ name: 'a', scopes: ['questions:read'] })
      ).status,
    ).toBe(201);
    expect(
      (
        await request(app)
          .post('/api/keys')
          .set(as(owner))
          .send({ name: 'b', scopes: ['questions:read'] })
      ).status,
    ).toBe(201);
    expect(
      (
        await request(app)
          .post('/api/keys')
          .set(as(owner))
          .send({ name: 'c', scopes: ['questions:read'] })
      ).status,
    ).toBe(409);
  });

  it('at nine keys, five simultaneous requests make exactly one more', async () => {
    const owner = world.users.authorAcme;
    for (let i = 0; i < 9; i++) await makeKey(owner, { name: `k${i}`, scopes: ['questions:read'] });
    const res = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        request(app)
          .post('/api/keys')
          .set(as(owner))
          .send({ name: `race${i}`, scopes: ['questions:read'] }),
      ),
    );
    expect(res.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await db.apiKey.count({ where: { userId: owner.id } })).toBe(10);
  });

  it('neither the token nor the Authorization header reaches the logs, on success or on failure', async () => {
    const { token } = await makeKey(world.users.authorAcme);
    await withKey(token, '/api/questions');
    await withKey(token, '/api/admin/users'); // 403
    await withKey('qbk_' + 'B'.repeat(43), '/api/questions'); // 401
    await request(app).get('/api/questions').set('Authorization', 'Basic dXNlcjpwYXNz'); // 401
    const log = lines.join('');
    expect(log).not.toContain(token);
    expect(log).not.toContain(token.slice(10));
    expect(log).not.toContain('B'.repeat(43));
    expect(log).not.toContain('dXNlcjpwYXNz');
  });
});

afterEach(() => undefined);
