/**
 * T-42 QA attack suite (docs/qa/t-42-idempotency). Every test asserts the SECURE / CORRECT behaviour.
 *
 *  - Plain `it`          : attacked and did NOT break (verified secure), or a characterisation of a documented design limit.
 *  - `bug(...)`          : a real defect. It is `it.fails` so the suite stays green; run with QA_RED=1 to see it fail as a plain `it`
 *                          (that raw output is the evidence in docs/qa/t-42-idempotency/evidence/F*-test-output.txt).
 *  - QA_CAPTURE=1 writes the real request/response of each attack into docs/qa/t-42-idempotency/evidence/ (redacted).
 */
import net from 'node:net';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { claimKey, purgeExpiredKeys } from '../src/http/idempotency.js';
import {
  addQuestion,
  buildWorld,
  cookieFor,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';
import { evidence, evidenceText, verified, verifiedNote } from './idempotency.qa.capture.js';
import { stampede } from './race.js';
import { testDatabaseUrl } from './testDb.js';

const bug = process.env.QA_RED === '1' ? it : it.fails;

const db = makeDb();
const { app, lines } = makeApp(db);
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  lines.length = 0;
});
afterAll(() => db.$disconnect());

const TEXT = 'How would you shard a write-heavy table without downtime?';
const KEY = 'qa-key-0000000001';
const create = (u: { id: string }, body: object, key?: string) => {
  const r = request(app).post('/api/questions').set('Cookie', cookieFor(u.id));
  return (key ? r.set('Idempotency-Key', key) : r).send(body);
};
const review = (u: { id: string }, id: string, body: object, key?: string) => {
  const r = request(app).post(`/api/questions/${id}/review`).set('Cookie', cookieFor(u.id));
  return (key ? r.set('Idempotency-Key', key) : r).send(body);
};
const pending = (text = TEXT, extra: Record<string, unknown> = {}) =>
  addQuestion(db, world, { text, authorId: world.users.authorA.id, status: 'PENDING', ...extra });
const keyRows = () => db.idempotencyKey.count();
const noLeak = (text: string, ...needles: string[]) => {
  for (const n of needles) expect(text).not.toContain(n);
};

// ---------------------------------------------------------------------------------------------------------------------
describe('who can reach a stored answer: the key is claimed only after authentication and the role gate', () => {
  it('anonymous: a key that exists for a real user gets 401 and no stored answer', async () => {
    const first = await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const anon = await request(app)
      .post('/api/questions')
      .set('Idempotency-Key', KEY)
      .send({ text: TEXT });
    expect(anon.status).toBe(401);
    noLeak(anon.text, TEXT, first.body.question.id);
    verified('anonymous caller replays another user key', { res: anon, body: { text: TEXT } });
  });

  it('a logged-out session and a deactivated user are 401, even with a key that has a stored answer', async () => {
    const first = await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    await db.refreshToken.updateMany({
      where: { familyId: world.users.authorA.id },
      data: { revokedAt: new Date() },
    });
    const loggedOut = await create(world.users.authorA, { text: TEXT }, KEY);
    expect(loggedOut.status).toBe(401);
    noLeak(loggedOut.text, TEXT, first.body.question.id);

    await db.refreshToken.updateMany({
      where: { familyId: world.users.authorA.id },
      data: { revokedAt: null },
    });
    await db.appUser.update({ where: { id: world.users.authorA.id }, data: { active: false } });
    const off = await create(world.users.authorA, { text: TEXT }, KEY);
    expect(off.status).toBe(401);
    noLeak(off.text, TEXT, first.body.question.id);
    verified('logged-out session replays its key', { res: loggedOut, body: { text: TEXT } });
    verified('deactivated user replays its key', { res: off, body: { text: TEXT } });
  });

  it('a user without the create role (USER) cannot use any key on create: 403 before the claim, no row', async () => {
    const res = await create(world.users.plain, { text: TEXT }, KEY);
    expect(res.status).toBe(403);
    expect(await keyRows()).toBe(0);
    verified('USER role + key on create', { res, body: { text: TEXT } });
  });

  it('a role removed after the first success: a create replay is refused (the gate runs first)', async () => {
    const first = await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    await db.appUser.update({ where: { id: world.users.authorA.id }, data: { role: 'USER' } });
    const replay = await create(world.users.authorA, { text: TEXT }, KEY);
    expect(replay.status).toBe(403);
    noLeak(replay.text, TEXT, first.body.question.id);
    verified('create replay after AUTHOR role removed', { res: replay, body: { text: TEXT } });
  });

  it('an API key (read-only principal) cannot send a keyed write: 403, nothing claimed', async () => {
    const made = await request(app)
      .post('/api/keys')
      .set('Cookie', cookieFor(world.users.authorAcme.id))
      .send({ name: 'qa', scopes: ['questions:read'] })
      .expect(201);
    const token = made.body.token as string;
    const res = await request(app)
      .post('/api/questions')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', KEY)
      .send({ text: TEXT });
    expect(res.status).toBe(403);
    const rev = await pending();
    const res2 = await request(app)
      .post(`/api/questions/${rev.id}/review`)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', KEY)
      .send({ decision: 'APPROVED' });
    expect(res2.status).toBe(403);
    expect(await keyRows()).toBe(0);
    verified('API-key principal + Idempotency-Key on create and review', {
      res,
      body: { text: TEXT },
    });
  });

  it("another user's key is just a different key: B gets B's own action, never A's answer (create and review)", async () => {
    const mine = await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const theirs = await create(world.users.authorB, { text: TEXT }, KEY);
    expect(theirs.status).toBe(201); // B has no visibility of A's pending text, so no 409: B's own, new question
    expect(theirs.headers['idempotent-replayed']).toBeUndefined();
    expect(theirs.body.question.id).not.toBe(mine.body.question.id);
    expect(theirs.body.question.author.id).toBe(world.users.authorB.id);

    const q = await pending('A second pending question for the review key');
    await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY).expect(200);
    const q2 = await pending('A third pending question for the review key');
    const other = await review(world.users.admin, q2.id, { decision: 'APPROVED' }, KEY);
    expect(other.status).toBe(200);
    expect(other.headers['idempotent-replayed']).toBeUndefined();
    expect((await db.question.findUniqueOrThrow({ where: { id: q2.id } })).status).toBe('APPROVED');
    verified('same key, other user (create)', { res: theirs, body: { text: TEXT } });
  });

  it('the stored response carries exactly what the caller could read anyway (same fields as GET), nothing extra', async () => {
    const first = await create(
      world.users.authorA,
      { text: TEXT, tags: ['technology:react'] },
      KEY,
    );
    const replay = await create(
      world.users.authorA,
      { text: TEXT, tags: ['technology:react'] },
      KEY,
    );
    const get = await request(app)
      .get(`/api/questions/${first.body.question.id}`)
      .set('Cookie', cookieFor(world.users.authorA.id));
    expect(Object.keys(replay.body.question).sort()).toEqual(Object.keys(get.body.question).sort());
    noLeak(
      replay.text,
      'passwordHash',
      'argon2',
      'request_hash',
      'idempotency',
      world.users.authorA.email,
    );
    expect(replay.headers['cache-control']).toBe('no-store');
    verified('replay body fields and Cache-Control', { res: replay, body: { text: TEXT } });
  });

  it('no route exposes the key table; the 422 body says nothing about the stored request', async () => {
    await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const reused = await create(world.users.authorA, { text: `${TEXT} (changed)` }, KEY);
    expect(reused.status).toBe(422);
    expect(Object.keys(reused.body.error).sort()).toEqual(['code', 'message']);
    noLeak(reused.text, TEXT, 'hash', 'sha');
    verified('422 body', { res: reused, body: { text: `${TEXT} (changed)` } });
  });

  it('the key table is tied to its user by a cascading foreign key (a purged user leaves no keys behind)', async () => {
    const fk = await db.$queryRaw<{ confdeltype: string }[]>`
      SELECT confdeltype::text AS confdeltype FROM pg_constraint WHERE conname = 'idempotency_key_user_id_fkey'`;
    expect(fk[0]!.confdeltype).toBe('c');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('a replay is re-authorised and shows the question as it is now (QA F1, fixed)', () => {
  // Once a caller may no longer see / do the thing, a replay is refused like the keyless call is: it re-reads, it does not replay a copy.
  const dept = () => world.acme.id;

  it('F1a review replay after the reviewer lost the role: refused (403) once the reviewer lost the role', async () => {
    const q = await pending();
    const first = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    expect(first.status).toBe(200);
    await db.appUser.update({ where: { id: world.users.reviewer.id }, data: { role: 'USER' } });
    const keyless = await review(world.users.reviewer, q.id, { decision: 'APPROVED' });
    const replay = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    evidence(
      'F1a-request-response',
      {
        res: first,
        body: { decision: 'APPROVED' },
        label: 'step 1: reviewer approves with key (200)',
      },
      {
        res: keyless,
        body: { decision: 'APPROVED' },
        label: 'step 3a: same user, now role USER, NO key: refused',
      },
      {
        res: replay,
        body: { decision: 'APPROVED' },
        label: 'step 3b: same user, now role USER, SAME key: served',
      },
    );
    expect(keyless.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeGreaterThanOrEqual(400);
  });

  it('F1b review replay after the reviewer lost department access: 404 once the reviewer lost department access, and nothing of the question is shown', async () => {
    const q = await addQuestion(db, world, {
      text: TEXT,
      notes: 'CONFIDENTIAL-ANSWER-NOTES',
      authorId: world.users.authorAcme.id,
      departmentId: dept(),
      status: 'PENDING',
    });
    const first = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    expect(first.status).toBe(200);
    await db.departmentGrant.deleteMany({ where: { userId: world.users.reviewer.id } });
    const get = await request(app)
      .get(`/api/questions/${q.id}`)
      .set('Cookie', cookieFor(world.users.reviewer.id));
    const replay = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    evidence(
      'F1b-request-response',
      {
        res: first,
        body: { decision: 'APPROVED' },
        label: 'step 1: reviewer (Acme grant) approves with key',
      },
      { res: get, label: 'step 3a: GET after the grant was revoked: 404' },
      {
        res: replay,
        body: { decision: 'APPROVED' },
        label: 'step 3b: replay of the key after the grant was revoked',
      },
    );
    expect(get.status).toBe(404);
    expect(replay.status).toBe(404);
    noLeak(replay.text, 'CONFIDENTIAL-ANSWER-NOTES');
  });

  it('F1c review replay after an admin soft-deleted the question: 404 once an admin soft-deleted the question', async () => {
    const q = await pending();
    await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY).expect(200);
    await db.question.update({ where: { id: q.id }, data: { deletedAt: new Date() } });
    const replay = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    evidence('F1c-request-response', {
      res: replay,
      body: { decision: 'APPROVED' },
      label: 'replay after soft delete',
    });
    expect(replay.status).toBe(404);
  });

  it('F1d create replay after an admin soft-deleted the new question: 404 once an admin soft-deleted the new question', async () => {
    const first = await create(
      world.users.authorA,
      { text: TEXT, answerNotes: 'PRIVATE-NOTES' },
      KEY,
    );
    await db.question.update({
      where: { id: first.body.question.id },
      data: { deletedAt: new Date() },
    });
    const get = await request(app)
      .get(`/api/questions/${first.body.question.id}`)
      .set('Cookie', cookieFor(world.users.authorA.id));
    const replay = await create(
      world.users.authorA,
      { text: TEXT, answerNotes: 'PRIVATE-NOTES' },
      KEY,
    );
    evidence(
      'F1d-request-response',
      { res: get, label: 'GET of the deleted question: 404' },
      { res: replay, body: { text: TEXT }, label: 'replay of the create key: 201 + full body' },
    );
    expect(get.status).toBe(404);
    expect(replay.status).not.toBe(201);
  });

  it('create replay is re-authorised for the department: grant revoked or department deleted = 404 (correct, but a retry of a success reads as an error)', async () => {
    const body = { text: TEXT, departmentId: dept() };
    await create(world.users.authorAcme, body, KEY).expect(201);
    await db.departmentGrant.deleteMany({ where: { userId: world.users.authorAcme.id } });
    const revoked = await create(world.users.authorAcme, body, KEY);
    expect(revoked.status).toBe(404);
    noLeak(revoked.text, TEXT);
    verified('create replay after department grant revoked', { res: revoked, body });
  });

  it('review replay when the reviewer is deactivated: 401 (auth runs first)', async () => {
    const q = await pending();
    await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY).expect(200);
    await db.appUser.update({ where: { id: world.users.reviewer.id }, data: { active: false } });
    const replay = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    expect(replay.status).toBe(401);
  });

  it('the replay window is the key lifetime: after expiry the same replay is a fresh, fully authorised request', async () => {
    const q = await pending();
    await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY).expect(200);
    await db.appUser.update({ where: { id: world.users.reviewer.id }, data: { role: 'USER' } });
    await db.idempotencyKey.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const after = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    expect(after.status).toBeGreaterThanOrEqual(400);
    expect(after.headers['idempotent-replayed']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('the header as an injection vector', () => {
  const sql = `'; DROP TABLE idempotency_key;--`;
  it.each([
    ['sql-ish', sql],
    ['unicode', 'ключ-ключ-ключ-ключ'],
    ['emoji', '🔑🔑🔑🔑🔑🔑🔑🔑'],
    ['spaces', 'abc def ghi jkl'],
    ['comma list', 'aaaaaaaa,bbbbbbbb'],
    ['too short', 'abc'],
    ['129 chars', 'a'.repeat(129)],
    ['path traversal', '../../etc/passwd'],
    ['null-ish', 'null'.padEnd(8, 'x') + '\\u0000'],
    ['wildcard', '%%%%%%%%%%'],
  ])('%s is a 400, nothing is written, and the key is never echoed', async (_n, bad) => {
    // supertest/Node refuse non-latin1 / control characters client-side; encode the way a browser would (latin1-safe) or send raw below
    let res;
    try {
      res = await create(world.users.authorA, { text: TEXT }, bad);
    } catch {
      return; // the HTTP client itself refused to send the header: nothing reached the server (covered by the raw-socket test)
    }
    expect(res.status).toBe(400);
    expect(res.text).not.toContain(bad);
    expect(await db.question.count()).toBe(0);
    expect(await keyRows()).toBe(0);
    const t = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int n FROM idempotency_key`;
    expect(t[0]!.n).toBe(0); // table still exists
  });

  const raw = (headers: string[], body = JSON.stringify({ text: TEXT })) =>
    new Promise<string>((resolve) => {
      const server = app.listen(0, () => {
        const { port } = server.address() as net.AddressInfo;
        const s = net.connect(port, '127.0.0.1');
        let out = '';
        s.on('data', (d) => (out += d.toString('latin1')));
        s.on('error', () => resolve(out)); // the server may reset an over-long request: the status line (if any) is what we assert on
        s.on('close', () => {
          server.close();
          resolve(out);
        });
        s.write(
          [
            'POST /api/questions HTTP/1.1',
            'Host: localhost',
            `Cookie: ${cookieFor(world.users.authorA.id)}`,
            'Content-Type: application/json',
            `Content-Length: ${Buffer.byteLength(body)}`,
            'Connection: close',
            ...headers,
            '',
            body,
          ].join('\r\n'),
        );
      });
    });
  const status = (r: string) => Number(/^HTTP\/1\.1 (\d+)/.exec(r)?.[1]);

  it('raw socket: a repeated header, a NUL byte, CRLF smuggling, 64 KB and mixed case never create a row or reach SQL', async () => {
    const dup = await raw(['Idempotency-Key: aaaaaaaa11', 'Idempotency-Key: bbbbbbbb22']);
    expect(status(dup)).toBe(400); // Node joins repeated headers with ", ": not a valid key
    const nul = await raw(['Idempotency-Key: abcdefgh\0ijkl']);
    expect([400, 431]).toContain(status(nul));
    const crlf = await raw(['Idempotency-Key: abcdefgh12\r\nX-Injected: 1']);
    // CRLF is a header terminator on the wire: the key is "abcdefgh12" and X-Injected is another header. It must not matter.
    expect([201, 409]).toContain(status(crlf));
    const huge = await raw([`Idempotency-Key: ${'a'.repeat(65536)}`]);
    expect([400, 431]).toContain(status(huge));
    const latin1 = await raw(['Idempotency-Key: caf\xe9caf\xe9caf\xe9']);
    expect(status(latin1)).toBe(400);
    const empty = await raw(['Idempotency-Key:']);
    expect(status(empty)).toBe(400);
    const MIX = JSON.stringify({ text: 'Why would you pick an LRU cache over an LFU cache here?' });
    const mixed = await raw(['iDeMpOtEnCy-kEy: mixedcase-key-01'], MIX);
    expect(status(mixed)).toBe(201);
    expect(await db.idempotencyKey.count({ where: { key: 'mixedcase-key-01' } })).toBe(1);
    const second = await raw(['IDEMPOTENCY-KEY: mixedcase-key-01'], MIX);
    expect(status(second)).toBe(201);
    expect(second).toMatch(/idempotent-replayed: true/i);
    const keys = (await db.idempotencyKey.findMany()).map((k) => k.key).sort();
    expect(keys).toEqual(['abcdefgh12', 'mixedcase-key-01'].sort());
    verifiedNote(
      'raw-socket header attacks (repeated, NUL, CRLF, 64 KB, latin1, empty, mixed case)',
      [
        ['repeated', dup],
        ['NUL', nul],
        ['CRLF', crlf],
        ['64KB', huge.slice(0, 400)],
        ['latin1', latin1],
        ['empty', empty],
        ['mixed case 1st', mixed],
        ['mixed case 2nd (replay)', second],
      ]
        .map(([n, r]) => `--- ${n}\n${r}`)
        .join('\n'),
    );
  });

  it('leading/trailing whitespace is trimmed by the HTTP layer, so " key " and "key" are one key', async () => {
    const a = await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const b = await request(app)
      .post('/api/questions')
      .set('Cookie', cookieFor(world.users.authorA.id))
      .set('Idempotency-Key', `  ${KEY}  `)
      .send({ text: TEXT });
    expect(b.status).toBe(201);
    expect(b.body.question.id).toBe(a.body.question.id);
  });

  it('CHARACTERISATION (Info): the request log records the key header verbatim (cookie and authorization are redacted, the key is not)', async () => {
    await create(world.users.authorA, { text: TEXT }, 'secret-looking-key-xyz').expect(201);
    const log = lines.join('');
    expect(log).toContain('"idempotency-key":"secret-looking-key-xyz"');
    expect(log).not.toMatch(/"cookie":"[^[]/);
    verifiedNote(
      'F5 log line carrying the key (Info)',
      lines
        .filter((l) => l.includes('idempotency-key'))
        .map((l) => l.slice(0, 700))
        .join('\n'),
    );
  });

  it('a key in the body or the query string is not a key (strict body schema, ignored query)', async () => {
    const inBody = await create(world.users.authorA, { text: TEXT, idempotencyKey: KEY });
    expect(inBody.status).toBe(400);
    const inQuery = await request(app)
      .post(`/api/questions?idempotencyKey=${KEY}`)
      .set('Cookie', cookieFor(world.users.authorA.id))
      .send({ text: TEXT });
    expect(inQuery.status).toBe(201);
    expect(await keyRows()).toBe(0);
  });
});

describe('F10 a well-formed key on a route that does not implement it', () => {
  it('CHARACTERISATION (Info): PATCH, DELETE and POST /api/keys silently ignore the header: no 400, no replay, no row, every repeat runs again', async () => {
    const q = await create(world.users.authorA, { text: TEXT }).expect(201);
    const id = q.body.question.id as string;
    const as = { Cookie: cookieFor(world.users.authorA.id) };
    const patch = (body: object) =>
      request(app).patch(`/api/questions/${id}`).set(as).set('Idempotency-Key', KEY).send(body);
    const one = await patch({ answerNotes: 'one' });
    const two = await patch({ answerNotes: 'two' }); // a different body with the same key: a keyed route would say 422
    evidence(
      'F10-request-response',
      { res: one, body: { answerNotes: 'one' }, label: 'PATCH with a well-formed key' },
      {
        res: two,
        body: { answerNotes: 'two' },
        label: 'PATCH, same key, different body: both run, no 422',
      },
    );
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(two.headers['idempotent-replayed']).toBeUndefined();

    const key = () =>
      request(app)
        .post('/api/keys')
        .set(as)
        .set('Idempotency-Key', 'qa-key-apikeys-0001')
        .send({ name: 'qa', scopes: ['questions:read'] });
    expect([(await key()).status, (await key()).status]).toEqual([201, 201]);
    expect(await db.apiKey.count()).toBe(2); // two keys created by "the same" keyed request

    const del = () =>
      request(app)
        .delete(`/api/questions/${id}`)
        .set(as)
        .set('Idempotency-Key', 'qa-key-delete-0001');
    expect([(await del()).status, (await del()).status]).toEqual([204, 404]);
    expect(await keyRows()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('logic loopholes: what counts as "the same request"', () => {
  it('create: key order, whitespace, omitted vs explicit defaults and padded text are ONE request (replay, not 422)', async () => {
    await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const variants: string[] = [
      `{"confirmNotDuplicate":false,"tags":[],"answerNotes":"","text":"${TEXT}"}`, // reordered + explicit defaults
      `  {\n  "text" : "${TEXT}"\n}  `, // whitespace
      `{"text":"   ${TEXT}   "}`, // padded text (zod trims)
    ];
    for (const v of variants) {
      const r = await request(app)
        .post('/api/questions')
        .set('Cookie', cookieFor(world.users.authorA.id))
        .set('Idempotency-Key', KEY)
        .set('Content-Type', 'application/json')
        .send(v);
      expect(r.status, v).toBe(201);
      expect(r.headers['idempotent-replayed'], v).toBe('true');
    }
    expect(await db.question.count()).toBe(1);
  });

  it('create: confirmNotDuplicate true vs false after a success is a different request (422), never a second question', async () => {
    await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const forced = await create(
      world.users.authorA,
      { text: TEXT, confirmNotDuplicate: true },
      KEY,
    );
    expect(forced.status).toBe(422);
    expect(await db.question.count()).toBe(1);
    verified('same key, confirmNotDuplicate flipped after success', {
      res: forced,
      body: { text: TEXT, confirmNotDuplicate: true },
    });
  });

  it('CHARACTERISATION (design strictness, Info): tag order, duplicate tags and an upper-case :id are different requests (422)', async () => {
    const t1 = ['technology:react', 'technology:nodejs'];
    await create(world.users.authorA, { text: TEXT, tags: t1 }, KEY).expect(201);
    const swapped = await create(world.users.authorA, { text: TEXT, tags: [...t1].reverse() }, KEY);
    expect(swapped.status).toBe(422);
    const dupes = await create(world.users.authorA, { text: TEXT, tags: [...t1, t1[0]!] }, KEY);
    expect(dupes.status).toBe(422);

    const q = await pending('Pending question for the upper-case id check');
    await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, 'qa-key-uppercase-1').expect(
      200,
    );
    const upper = await review(
      world.users.reviewer,
      q.id.toUpperCase(),
      { decision: 'APPROVED' },
      'qa-key-uppercase-1',
    );
    expect(upper.status).toBe(422);
    evidence('F6-request-response', {
      res: swapped,
      body: { text: TEXT, tags: [...t1].reverse() },
      label: 'tags in another order',
    });
  });

  it('one key cannot cross routes: create then review, and review then create, are both 422 and change nothing', async () => {
    const q = await pending('Pending question to cross the routes');
    const admin = world.users.admin; // may both create and review, so both orders are reachable with ONE (user, key)
    const made = await create(admin, { text: TEXT }, KEY).expect(201);
    const asReview = await review(admin, q.id, { decision: 'APPROVED' }, KEY);
    expect(asReview.status).toBe(422);
    noLeak(asReview.text, made.body.question.id);
    expect((await db.question.findUniqueOrThrow({ where: { id: q.id } })).status).toBe('PENDING');

    const K2 = 'qa-key-cross-0002';
    await review(admin, q.id, { decision: 'APPROVED' }, K2).expect(200);
    const asCreate = await create(admin, { text: 'Admin asks something quite new here' }, K2);
    expect(asCreate.status).toBe(422);
    expect(
      await db.question.count({ where: { text: 'Admin asks something quite new here' } }),
    ).toBe(0);
    verified('key reused across routes, create -> review', {
      res: asReview,
      body: { decision: 'APPROVED' },
    });
    verified('key reused across routes, review -> create', {
      res: asCreate,
      body: { text: 'Admin asks something quite new here' },
    });
  });

  it('approve with K then a different decision with K: 422, the first decision stands, one notification', async () => {
    const q = await pending();
    await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY).expect(200);
    const flip = await review(
      world.users.reviewer,
      q.id,
      { decision: 'REJECTED', note: 'changed my mind' },
      KEY,
    );
    expect(flip.status).toBe(422);
    const row = await db.question.findUniqueOrThrow({ where: { id: q.id } });
    expect(row.status).toBe('APPROVED');
    expect(await db.notification.count()).toBe(1);
    // same decision, different note: also a different request
    const note = await review(
      world.users.reviewer,
      q.id,
      { decision: 'APPROVED', note: 'with a note now' },
      KEY,
    );
    expect(note.status).toBe(422);
    verified('approve K then reject with the same K', {
      res: flip,
      body: { decision: 'REJECTED', note: 'changed my mind' },
    });
  });

  it('review replay: a different :id with the same body is 422 (scope), and an invisible id is not an oracle', async () => {
    const q = await pending();
    await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY).expect(200);
    const ghost = '99999999-9999-4999-8999-999999999999';
    const onGhost = await review(world.users.reviewer, ghost, { decision: 'APPROVED' }, KEY);
    expect(onGhost.status).toBe(422);
    // a never-claimed key on the same ghost id is a plain 404, identical to an existing-but-invisible question
    const hidden = await addQuestion(db, world, {
      text: 'Hidden dept question',
      authorId: world.users.authorGlobex.id,
      departmentId: world.globex.id,
      status: 'PENDING',
    });
    const a = await review(
      world.users.reviewer,
      ghost,
      { decision: 'APPROVED' },
      'qa-key-oracle-001',
    );
    const b = await review(
      world.users.reviewer,
      hidden.id,
      { decision: 'APPROVED' },
      'qa-key-oracle-002',
    );
    expect([a.status, b.status]).toEqual([404, 404]);
    expect(a.body).toEqual(b.body);
    verified(
      'invisible vs nonexistent id with a fresh key (same 404)',
      { res: a, body: { decision: 'APPROVED' } },
      { res: b, body: { decision: 'APPROVED' } },
    );
  });

  it('a replay shows the question as it is now, not as it was (only the id is stored)', async () => {
    const first = await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    await db.question.update({
      where: { id: first.body.question.id },
      data: { answerNotes: 'edited later' },
    });
    const replay = await create(world.users.authorA, { text: TEXT }, KEY);
    expect(replay.body.question.answerNotes).toBe('edited later');
    expect(replay.body.question.id).toBe(first.body.question.id);
  });
});

describe('server-side consequences of the two web-key gaps (F3, F2)', () => {
  it('F2: the first create succeeded but its reply was lost; the reopened form has a NEW key and is told "duplicate" (the key protection is gone)', async () => {
    const first = await create(world.users.authorA, { text: TEXT }, 'form-open-one-00001').expect(
      201,
    );
    const reopened = await create(world.users.authorA, { text: TEXT }, 'form-open-two-00002');
    evidence(
      'F2-request-response',
      {
        res: first,
        body: { text: TEXT },
        label: 'step 1: save, the server stores it, the browser never hears back',
      },
      {
        res: reopened,
        body: { text: TEXT },
        label:
          'step 2: form reopened (new key), same text: refused as a duplicate of the question the user just saved',
      },
    );
    expect(reopened.status).toBe(409);
    // and the "submit anyway" the dialog offers now writes a SECOND copy
    const anyway = await create(
      world.users.authorA,
      { text: TEXT, confirmNotDuplicate: true },
      'form-open-two-00003',
    );
    expect(anyway.status).toBe(201);
    expect(await db.question.count({ where: { text: TEXT } })).toBe(2);
  });

  it('F3: a key whose first use succeeded (reply lost) and is reused by the same decision on ANOTHER question is a 422 forever (until the hook is rebuilt)', async () => {
    const q1 = await pending();
    const q2 = await pending('A different pending question for the second review');
    await review(world.users.reviewer, q1.id, { decision: 'APPROVED' }, KEY).expect(200);
    const second = await review(world.users.reviewer, q2.id, { decision: 'APPROVED' }, KEY);
    evidence('F3-request-response', {
      res: second,
      body: { decision: 'APPROVED' },
      label: 'same key and decision, other question',
    });
    expect(second.status).toBe(422);
    expect((await db.question.findUniqueOrThrow({ where: { id: q2.id } })).status).toBe('PENDING');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('the stored JSON round trip and keyed/keyless parity', () => {
  const nasty: [string, Record<string, unknown>][] = [
    ['NUL in text', { text: `abc\u0000def ${TEXT}` }],
    ['NUL in notes', { text: TEXT, answerNotes: 'a\u0000b' }],
    ['lone high surrogate', { text: `${TEXT} \ud800`, answerNotes: 'x\udc00y' }],
    [
      'astral emoji + RTL override + zero width + combining',
      { text: `${TEXT} 😀\u202e\u200b\u0301`, answerNotes: '𝔘𝔫𝔦𝔠𝔬𝔡𝔢 \u2028\u2029' },
    ],
    ['quote, backslash, json-ish', { text: `${TEXT} "\\ {"a":1}`, answerNotes: '\\u0000 \\n "' }],
    ['max text (1000)', { text: 'x'.repeat(1000) }],
    ['max notes (10000)', { text: TEXT, answerNotes: 'n'.repeat(10_000) }],
    ['text 1001 (too long)', { text: 'x'.repeat(1001) }],
    ['all tags repeated to 30', { text: TEXT, tags: Array(30).fill('technology:react') }],
    ['31 tags', { text: TEXT, tags: Array(31).fill('technology:react') }],
    ['unknown tag', { text: TEXT, tags: ['technology:nope'] }],
    ['extra field', { text: TEXT, status: 'APPROVED' }],
    ['prototype pollution', JSON.parse('{"text":"' + TEXT + '","__proto__":{"x":1}}')],
    ['blank text', { text: '    ' }],
    ['null text', { text: null }],
  ];
  it.each(nasty)(
    '%s: keyed behaves exactly like keyless (status, error code, stored text), and the replay equals the first answer',
    async (_n, body) => {
      const keyless = await create(world.users.authorA, body);
      const keyed = await create(world.users.authorB, body, KEY);
      expect(keyed.status).toBe(keyless.status);
      expect(keyed.body.error?.code).toBe(keyless.body.error?.code);
      if (keyed.status === 201) {
        expect(keyed.body.question.text).toBe(keyless.body.question.text);
        expect(keyed.body.question.answerNotes).toBe(keyless.body.question.answerNotes);
        const replay = await create(world.users.authorB, body, KEY);
        expect(replay.status).toBe(201);
        expect(replay.body).toEqual(keyed.body);
        const get = await request(app)
          .get(`/api/questions/${keyed.body.question.id}`)
          .set('Cookie', cookieFor(world.users.authorB.id));
        expect(replay.body.question).toEqual(get.body.question);
      } else {
        expect(await keyRows()).toBe(0);
      }
    },
  );

  it('F4 the replay body is identical to the first answer (it is re-read the way the first was built, not rebuilt from jsonb)', async () => {
    const first = await create(world.users.authorA, { text: TEXT }, KEY);
    const replay = await create(world.users.authorA, { text: TEXT }, KEY);
    evidence(
      'F4-request-response',
      {
        res: first,
        body: { text: TEXT },
        label: 'first answer (key order as the service built it)',
      },
      {
        res: replay,
        body: { text: TEXT },
        label: 'replay (key order as Postgres jsonb stores it)',
      },
    );
    expect(replay.status).toBe(201);
    expect(replay.text).toBe(first.text);
  });

  it('a body over 100 KB is a 413 before any claim; neither it nor a keyed request leaves a row', async () => {
    const big = await request(app)
      .post('/api/questions')
      .set('Cookie', cookieFor(world.users.authorA.id))
      .set('Idempotency-Key', KEY)
      .send({ text: TEXT, answerNotes: 'a'.repeat(200_000) });
    expect(big.status).toBe(413);
    expect(await keyRows()).toBe(0);
    verified('oversized keyed body', { res: big, body: '[200 KB body omitted]' });
  });

  // PRE-EXISTING, not caused by T-42 (the keyless request fails identically): src/http/nul.ts recurses without a depth limit.
  bug(
    'F7 (pre-existing) a 5000-deep JSON array, even unauthenticated and keyless, is a 500 (RangeError in hasNul), not a 400',
    async () => {
      const res = await request(app)
        .post('/api/questions')
        .set('Content-Type', 'application/json')
        .send('['.repeat(5000) + ']'.repeat(5000));
      evidence('F7-request-response', {
        res,
        body: '[5000 x "[" then 5000 x "]"]',
        label: 'anonymous, no key, 10 KB',
      });
      expect(res.status).toBe(400);
    },
  );
});

// ---------------------------------------------------------------------------------------------------------------------
describe('concurrency invariants (not winners)', () => {
  it('same key, three different bodies, three attempts each, at once: one question, only 201 or 422, every 201 is the same question, no 5xx', async () => {
    const bodies = [1, 2, 3].map((i) => ({
      text: `Concurrent body number ${i}: ${TEXT} ${'zyxwv'.repeat(i * 7)}`,
    }));
    const results = await Promise.all(
      bodies.flatMap((b) => [0, 1, 2].map(() => create(world.users.authorA, b, KEY))),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
    expect(new Set(statuses)).toEqual(new Set([201, 422]));
    expect(
      new Set(results.filter((r) => r.status === 201).map((r) => r.body.question.id)).size,
    ).toBe(1);
    for (const r of results.filter((r) => r.status === 422))
      expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await db.question.count()).toBe(1);
    expect(await keyRows()).toBe(1);
    expect(await db.auditEvent.count({ where: { type: 'QUESTION_CREATED' } })).toBe(1);
    verifiedNote(
      '9 parallel attempts, 1 key, 3 bodies',
      results.map((r) => `${r.status} ${r.headers['idempotent-replayed'] ?? ''}`).join('\n'),
    );
  });

  it('same key from two users at once: two independent creates, no replay, no interference', async () => {
    const [a, b] = await Promise.all([
      create(world.users.authorA, { text: TEXT }, KEY),
      create(world.users.authorB, { text: TEXT }, KEY),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.question.id).not.toBe(b.body.question.id);
    expect(await keyRows()).toBe(2);
  });

  it('keyed and keyless creates of the same text racing: one question, only 201/409, keyed 201s share an id', async () => {
    const reqs = [
      ...Array.from({ length: 3 }, () => () => create(world.users.authorA, { text: TEXT }, KEY)),
      ...Array.from({ length: 3 }, () => () => create(world.users.authorA, { text: TEXT })),
    ];
    const lockSql = `SELECT pg_advisory_xact_lock(hashtextextended(btrim(regexp_replace(lower('${TEXT}'), '[^[:alnum:]]+', ' ', 'g')), 0))`;
    const res = await stampede(lockSql, reqs);
    // all 3 keyed attempts are waiting on the first claim, the keyless ones on the lock: both orders are possible
    expect(res.filter((r) => r.status >= 500)).toEqual([]);
    expect(new Set(res.map((r) => r.status))).toEqual(new Set([201, 409]));
    expect(await db.question.count({ where: { text: TEXT } })).toBe(1);
    const ids = new Set(res.filter((r) => r.status === 201).map((r) => r.body.question.id));
    expect(ids.size).toBe(1);
    const keyed = res.slice(0, 3);
    expect(new Set(keyed.map((r) => r.status)).size).toBe(1); // a keyed group is all-201 (replays) or all-409 (key released each time)
  });

  it('a keyed 409 race: both attempts refused, key released, two audit rows, nothing stuck', async () => {
    await addQuestion(db, world, { text: TEXT, authorId: world.users.authorB.id });
    const res = await Promise.all([
      create(world.users.authorA, { text: TEXT }, KEY),
      create(world.users.authorA, { text: TEXT }, KEY),
    ]);
    expect(res.map((r) => r.status)).toEqual([409, 409]);
    expect(await keyRows()).toBe(0);
    expect(await db.auditEvent.count({ where: { type: 'DUPLICATE_REJECTED' } })).toBe(2);
    const forced = await create(
      world.users.authorA,
      { text: TEXT, confirmNotDuplicate: true },
      KEY,
    );
    expect(forced.status).toBe(201);
  });

  it('deterministic: a waiter blocked on the question lock behind a keyed review replays it, once (no double notification)', async () => {
    const q = await pending();
    const lockSql = `SELECT 1 FROM question WHERE id = '${q.id}' FOR UPDATE`;
    // two same-key reviews: the first claims then waits on the row lock; the second waits on the key. Both are inside their transactions.
    const res = await stampede(lockSql, [
      () => review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY),
      () => review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY),
    ]).catch((e: Error) => e);
    // stampede waits for BOTH to show up as lock-blocked; the second blocks on the key row, which is also a lock wait
    expect(res).not.toBeInstanceOf(Error);
    const rs = res as request.Response[];
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    expect(rs.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(1);
    expect(await db.notification.count({ where: { type: 'QUESTION_APPROVED' } })).toBe(1);
  });

  it('mixed review burst on one question (same key x3, other key, keyless, an admin delete): no deadlock, no 5xx', async () => {
    const q = await pending();
    const res = await Promise.all([
      review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY),
      review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY),
      review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY),
      review(world.users.admin, q.id, { decision: 'REJECTED', note: 'no' }, 'qa-key-other-0001'),
      review(world.users.reviewer, q.id, { decision: 'APPROVED' }),
      request(app).delete(`/api/questions/${q.id}`).set('Cookie', cookieFor(world.users.admin.id)),
    ]);
    expect(res.map((r) => r.status).filter((s) => s >= 500)).toEqual([]);
    expect(lines.join('')).not.toMatch(/deadlock/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('expiry boundary and the purge racing a takeover (real Postgres clocks, raw SQL)', () => {
  async function stored() {
    const first = await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const row = await db.idempotencyKey.findFirstOrThrow();
    return { first, idem: { userId: row.userId, key: row.key, requestHash: row.requestHash } };
  }

  it('a key whose expires_at equals now() is still live (strict <): replay; 1 ms older is taken over', async () => {
    const { first, idem } = await stored();
    const atNow = await db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE idempotency_key SET expires_at = now()`;
      return claimKey(tx, idem);
    });
    expect((atNow as { id: string }).id).toBe(first.body.question.id); // the stored answer (the question view itself)
    const older = await db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE idempotency_key SET expires_at = now() - interval '1 millisecond'`;
      return claimKey(tx, idem);
    });
    expect(older).toBeNull();
  });

  it('five parallel requests with the same EXPIRED key and body: one takeover, one question, five 201s, four replays', async () => {
    await create(world.users.authorA, { text: TEXT }, KEY).expect(201);
    await db.question.updateMany({ data: { deletedAt: new Date() } }); // the old action is long gone; only the stale key row is left
    await db.idempotencyKey.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await Promise.all(
      Array.from({ length: 5 }, () => create(world.users.authorA, { text: TEXT }, KEY)),
    );
    expect(res.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(res.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(4);
    expect(new Set(res.map((r) => r.body.question.id)).size).toBe(1);
    expect(await db.question.count({ where: { deletedAt: null } })).toBe(1);
    expect(await keyRows()).toBe(1);
  });

  it('purge deleting while a takeover is uncommitted never removes the taken-over (now fresh) row', async () => {
    const { idem } = await stored();
    await db.idempotencyKey.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    // two bystanders: one stale (must go), one live (must stay), so the purge predicate itself is under test too
    const bystander = (key: string, ms: number) =>
      db.idempotencyKey.create({
        data: { userId: idem.userId, key, requestHash: 'h', expiresAt: new Date(Date.now() + ms) },
      });
    await bystander('bystander-stale-001', -5000);
    await bystander('bystander-live-0001', 3_600_000);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let claimedNull = false;
    const taking = db.$transaction(async (tx) => {
      claimedNull = (await claimKey(tx, idem)) === null; // takeover, uncommitted
      await gate;
    });
    await vi_waitFor(() => claimedNull);
    const purging = purgeExpiredKeys(db); // blocks on the row lock, then must re-check its predicate
    await new Promise((r) => setTimeout(r, 150));
    release();
    await taking;
    expect(await purging).toBe(1); // only the stale bystander: never the taken-over row, never the live bystander
    expect(await keyRows()).toBe(2);
    expect((await db.idempotencyKey.findMany()).map((k) => k.key).sort()).toEqual(
      ['bystander-live-0001', idem.key].sort(),
    );
    const row = await db.idempotencyKey.findFirstOrThrow();
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('a purge that has deleted the expired row (uncommitted) makes a concurrent claim wait, then claim cleanly', async () => {
    const { idem } = await stored();
    await db.idempotencyKey.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const c = new pg.Client({ connectionString: testDatabaseUrl() });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM idempotency_key WHERE expires_at < now()');
      let done = false;
      const claim = db
        .$transaction(async (tx) => claimKey(tx, idem))
        .then((r) => ((done = true), r));
      await new Promise((r) => setTimeout(r, 200));
      expect(done).toBe(false); // waiting on the deleter
      await c.query('COMMIT');
      expect(await claim).toBeNull(); // claimed fresh
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  });
});

async function vi_waitFor(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// keep the evidence helper referenced even when QA_CAPTURE is off
void evidenceText;
