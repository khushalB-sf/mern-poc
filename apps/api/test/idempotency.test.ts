/** Idempotency keys (T-42): a retry of a write must be safe. See docs/201/T-42-idempotency-keys.md. */
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { purgeExpiredKeys } from '../src/http/idempotency.js';
import { startMaintenance } from '../src/maintenance.js';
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
const { app } = makeApp(db);
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const TEXT = 'How would you shard a write-heavy table without downtime?';
const KEY = 'form-open-0001-aaaa';
const review = (u: { id: string }, id: string, body: object, key?: string) => {
  const r = request(app).post(`/api/questions/${id}/review`).set('Cookie', cookieFor(u.id));
  return (key ? r.set('Idempotency-Key', key) : r).send(body);
};
const post = (u: { id: string }, body: object, key?: string) => {
  const r = request(app).post('/api/questions').set('Cookie', cookieFor(u.id));
  return (key ? r.set('Idempotency-Key', key) : r).send(body);
};

describe('without a key (the control: behaviour must stay exactly as before)', () => {
  // The retry of a create whose reply was lost: the first attempt DID succeed.
  it('a retry of a successful create is refused as a duplicate of itself, and writes nothing', async () => {
    const first = await post(world.users.authorA, { text: TEXT });
    expect(first.status).toBe(201);
    const retry = await post(world.users.authorA, { text: TEXT });
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe('DUPLICATE_SUSPECTED');
    expect(retry.body.error.matches[0].id).toBe(first.body.question.id);
    expect(await db.question.count({ where: { text: TEXT } })).toBe(1);
  });
});

describe('with a key: a retry of a create that succeeded is answered, not refused', () => {
  it('replays the first answer, flagged as a replay, and writes nothing more', async () => {
    const first = await post(world.users.authorA, { text: TEXT }, KEY);
    expect(first.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();

    const retry = await post(world.users.authorA, { text: TEXT }, KEY);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body); // nothing changed in between, so the re-read answer is the same

    expect(await db.question.count({ where: { text: TEXT } })).toBe(1);
    expect(await db.auditEvent.count({ where: { type: 'QUESTION_CREATED' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { type: 'DUPLICATE_REJECTED' } })).toBe(0);
    expect(await db.idempotencyKey.count()).toBe(1);
  });

  it('the same key with a different request is a 422, and writes nothing', async () => {
    await post(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const reused = await post(world.users.authorA, { text: `${TEXT} (another)` }, KEY);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await db.question.count()).toBe(1);
  });

  it('a key belongs to its user: someone else sending it gets their own request, never the stored answer', async () => {
    const mine = await post(world.users.authorA, { text: TEXT }, KEY).expect(201);
    const theirs = await post(world.users.authorB, { text: 'What is a write-ahead log?' }, KEY);
    expect(theirs.status).toBe(201);
    expect(theirs.headers['idempotent-replayed']).toBeUndefined();
    expect(theirs.body.question.id).not.toBe(mine.body.question.id);
    expect(await db.idempotencyKey.count()).toBe(2);
  });

  it('a malformed key is a 400 (the client believed it was protected and is not)', async () => {
    for (const bad of ['short', 'has spaces in it', 'x'.repeat(129)]) {
      const res = await post(world.users.authorA, { text: TEXT }, bad);
      expect(res.status).toBe(400);
    }
    expect(await db.question.count()).toBe(0);
  });
});

describe('a refusal gives the key back, a second tab is a second action', () => {
  it('a 409 does not use up the key: the same form can resubmit with "not a duplicate"', async () => {
    await addQuestion(db, world, { text: TEXT, authorId: world.users.authorB.id });
    const refused = await post(world.users.authorA, { text: TEXT }, KEY);
    expect(refused.status).toBe(409);
    expect(await db.idempotencyKey.count()).toBe(0);

    const forced = await post(world.users.authorA, { text: TEXT, confirmNotDuplicate: true }, KEY);
    expect(forced.status).toBe(201);
    expect(forced.headers['idempotent-replayed']).toBeUndefined();
  });

  it('two form opens carry two keys, so the duplicate detector still stops the second', async () => {
    await post(world.users.authorA, { text: TEXT }, 'tab-one-0000000001').expect(201);
    const tabTwo = await post(world.users.authorA, { text: TEXT }, 'tab-two-0000000002');
    expect(tabTwo.status).toBe(409);
    expect(tabTwo.body.error.code).toBe('DUPLICATE_SUSPECTED');
    expect(await db.question.count({ where: { text: TEXT } })).toBe(1);
  });
});

describe('concurrent identical requests', () => {
  it('five attempts at the same moment: one write, five identical answers', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => post(world.users.authorA, { text: TEXT }, KEY)),
    );
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(results.map((r) => r.body.question.id)).size).toBe(1);
    expect(results.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(4);
    expect(await db.question.count({ where: { text: TEXT } })).toBe(1);
    expect(await db.auditEvent.count({ where: { type: 'QUESTION_CREATED' } })).toBe(1);
    expect(await db.idempotencyKey.count()).toBe(1);
  });
});

describe('the review POST', () => {
  const pending = () =>
    addQuestion(db, world, { text: TEXT, authorId: world.users.authorA.id, status: 'PENDING' });

  it('a retry of a review that went through gets that review back; without a key it is refused', async () => {
    const q = await pending();
    const first = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    expect(first.status).toBe(200);
    const retry = await review(world.users.reviewer, q.id, { decision: 'APPROVED' }, KEY);
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);
    expect(await db.notification.count({ where: { type: 'QUESTION_APPROVED' } })).toBe(1);

    const keyless = await review(world.users.reviewer, q.id, { decision: 'APPROVED' });
    expect(keyless.status).toBeGreaterThanOrEqual(400); // the control: today's behaviour is unchanged
  });

  it('the route is part of the fingerprint: one key cannot approve a second question', async () => {
    const a = await pending();
    const b = await addQuestion(db, world, {
      text: 'A second pending question about caches',
      authorId: world.users.authorA.id,
      status: 'PENDING',
    });
    await review(world.users.reviewer, a.id, { decision: 'APPROVED' }, KEY).expect(200);
    const other = await review(world.users.reviewer, b.id, { decision: 'APPROVED' }, KEY);
    expect(other.status).toBe(422);
    expect((await db.question.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('PENDING');
  });

  it('a refused review leaves no key behind', async () => {
    const q = await pending();
    const refused = await review(world.users.authorB, q.id, { decision: 'APPROVED' }, KEY);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await db.idempotencyKey.count()).toBe(0);
    expect((await db.question.findUniqueOrThrow({ where: { id: q.id } })).status).toBe('PENDING');
  });
});

describe('expiry', () => {
  const expire = () =>
    db.idempotencyKey.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });

  it('an expired key counts as absent, even if the purge never ran', async () => {
    await post(world.users.authorA, { text: TEXT }, KEY).expect(201);
    await expire();
    const next = await post(world.users.authorA, { text: 'A new action reusing an old key' }, KEY);
    expect(next.status).toBe(201); // not 422: the old claim was taken over
    expect(next.headers['idempotent-replayed']).toBeUndefined();
  });

  it('the purge removes expired keys and only those', async () => {
    await post(world.users.authorA, { text: TEXT }, 'old-key-0000000001').expect(201);
    await expire();
    await post(world.users.authorA, { text: 'Another, still fresh' }, 'new-key-0000000002').expect(
      201,
    );
    expect(await purgeExpiredKeys(db)).toBe(1);
    const left = await db.idempotencyKey.findMany();
    expect(left.map((k) => k.key)).toEqual(['new-key-0000000002']);
  });

  it('the housekeeping timer runs it (at start, then every six hours), not only the test', async () => {
    await post(world.users.authorA, { text: TEXT }, KEY).expect(201);
    await expire();
    const timer = startMaintenance(db, pino({ level: 'silent' }));
    try {
      await vi.waitFor(async () => expect(await db.idempotencyKey.count()).toBe(0), 5000);
    } finally {
      clearInterval(timer);
    }
  });
});
