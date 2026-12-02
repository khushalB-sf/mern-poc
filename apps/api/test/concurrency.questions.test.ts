/**
 * T-33: what two overlapping requests on ONE QUESTION leave behind. Every pair runs in both orders (see test/race.ts: both
 * requests are inside their transactions together, and the first one in gets the lock first). For each we look at the row,
 * the audit log and the notifications, never only the status code.
 */
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addQuestion,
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
const { app } = makeApp(db, { RATE_LIMIT_API_PER_MIN: '100000' });
let world: World;
let reviewer2: { id: string };
let pending: { id: string };
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  reviewer2 = await db.appUser.create({
    data: {
      email: 'reviewer2@test.dev',
      name: 'reviewer2',
      role: 'REVIEWER',
      passwordHash: 'x',
      grants: { create: [{ departmentId: world.acme.id }] },
    },
  });
  await ensureSession(db, reviewer2.id);
  pending = await addQuestion(db, world, {
    text: 'What is the difference between a mutex and a semaphore?',
    authorId: world.users.authorAcme.id,
    departmentId: world.acme.id,
    status: 'PENDING',
  });
});

type Who = { id: string };
const lockRow = (id: string) => `SELECT 1 FROM question WHERE id = '${id}' FOR UPDATE`;
const review = (u: Who, decision: 'APPROVED' | 'REJECTED') => () =>
  request(app)
    .post(`/api/questions/${pending.id}/review`)
    .set('Cookie', cookieFor(u.id))
    .send({ decision, note: decision === 'REJECTED' ? 'needs work' : '' });
const edit = (u: Who, body: object) => () =>
  request(app).patch(`/api/questions/${pending.id}`).set('Cookie', cookieFor(u.id)).send(body);
const remove = (u: Who) => () =>
  request(app).delete(`/api/questions/${pending.id}`).set('Cookie', cookieFor(u.id));
const count = (type: string) =>
  db.auditEvent.count({ where: { type: type as never, questionId: pending.id } });
const row = () => db.question.findUniqueOrThrow({ where: { id: pending.id } });
const notificationsFor = (userId: string) => db.notification.count({ where: { userId } });

describe('two reviewers decide the same pending question', () => {
  it.each([
    ['approve, then reject', 'APPROVED', 'REJECTED'],
    ['reject, then approve', 'REJECTED', 'APPROVED'],
  ] as const)(
    '%s: the first decision stands, the second is told it is already reviewed',
    async (_n, d1, d2) => {
      const r = await race(
        lockRow(pending.id),
        review(world.users.reviewer, d1),
        review(reviewer2, d2),
      );
      expect(r.first.status).toBe(200);
      expect(r.second.status).toBe(409);
      expect(r.second.body.error.code).toBe('NOT_PENDING');
      const q = await row();
      expect(q.status).toBe(d1);
      expect(q.reviewedById).toBe(world.users.reviewer.id);
      // left behind: ONE decision in the log and ONE notification to the author, not two
      expect((await count('QUESTION_APPROVED')) + (await count('QUESTION_REJECTED'))).toBe(1);
      expect(await notificationsFor(world.users.authorAcme.id)).toBe(1);
    },
  );

  it('the other order: the second reviewer to arrive wins when they were first in the queue', async () => {
    const r = await race(
      lockRow(pending.id),
      review(reviewer2, 'APPROVED'),
      review(world.users.reviewer, 'REJECTED'),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 409]);
    expect((await row()).reviewedById).toBe(reviewer2.id);
  });

  it('an admin may overturn a decision, so reviewer then admin are BOTH recorded (that is the rule, not a race)', async () => {
    const r = await race(
      lockRow(pending.id),
      review(world.users.reviewer, 'APPROVED'),
      review(world.users.admin, 'REJECTED'),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 200]);
    expect((await row()).status).toBe('REJECTED');
    expect((await count('QUESTION_APPROVED')) + (await count('QUESTION_REJECTED'))).toBe(2);
  });
});

describe('a reviewer decides while the author edits', () => {
  const NEW_TEXT =
    'What is the difference between a mutex and a binary semaphore, with an example?';

  it('review first: it is approved, then the edit sends it back to PENDING with the new text', async () => {
    const r = await race(
      lockRow(pending.id),
      review(world.users.reviewer, 'APPROVED'),
      edit(world.users.authorAcme, { text: NEW_TEXT }),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 200]);
    const q = await row();
    expect(q.status).toBe('PENDING');
    expect(q.text).toBe(NEW_TEXT);
    expect(await count('QUESTION_APPROVED')).toBe(1);
    expect(await count('QUESTION_UPDATED')).toBe(1);
  });

  it('edit first: the approval lands on the NEW text, which the reviewer never saw (a known limitation)', async () => {
    const r = await race(
      lockRow(pending.id),
      edit(world.users.authorAcme, { text: NEW_TEXT }),
      review(world.users.reviewer, 'APPROVED'),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 200]);
    const q = await row();
    expect(q.status).toBe('APPROVED');
    expect(q.text).toBe(NEW_TEXT);
    // The review request carries no version, so it cannot say "I approved THIS wording". Closing this would need the review
    // call to send expectedUpdatedAt like the edit form does. See docs/201/T-33-concurrency-matrix.md (findings).
  });
});

describe('two people save an edit to the same question', () => {
  it('both opened the same version: the first save wins, the second is a 409 and changes nothing', async () => {
    const opened = (await row()).updatedAt.toISOString();
    const r = await race(
      lockRow(pending.id),
      edit(world.users.authorAcme, {
        text: 'First author wording of the question',
        expectedUpdatedAt: opened,
      }),
      edit(world.users.admin, {
        text: 'Admin wording of the same question',
        expectedUpdatedAt: opened,
      }),
    );
    expect(r.first.status).toBe(200);
    expect(r.second.status).toBe(409);
    expect(r.second.body.error.code).toBe('EDIT_CONFLICT');
    expect((await row()).text).toBe('First author wording of the question');
    expect(await count('QUESTION_UPDATED')).toBe(1);
  });

  it('without a version the last save silently wins (a lost update, by design: the version is optional)', async () => {
    const r = await race(
      lockRow(pending.id),
      edit(world.users.authorAcme, { text: 'First author wording of the question' }),
      edit(world.users.admin, { text: 'Admin wording of the same question' }),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 200]);
    expect((await row()).text).toBe('Admin wording of the same question'); // the author's edit is gone
    expect(await count('QUESTION_UPDATED')).toBe(2); // ...but the log shows both, so it can be reconstructed
  });
});

describe('an edit meets a delete', () => {
  it('edit first: the edit is saved, then the question is deleted', async () => {
    const r = await race(
      lockRow(pending.id),
      edit(world.users.authorAcme, { answerNotes: 'notes added' }),
      remove(world.users.admin),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 204]);
    expect((await row()).deletedAt).not.toBeNull();
    expect(await count('QUESTION_UPDATED')).toBe(1);
    expect(await count('QUESTION_DELETED')).toBe(1);
  });

  it('delete first: the edit finds nothing (404), writes nothing, and leaves no audit row', async () => {
    const r = await race(
      lockRow(pending.id),
      remove(world.users.admin),
      edit(world.users.authorAcme, { answerNotes: 'notes added' }),
    );
    expect([r.first.status, r.second.status]).toEqual([204, 404]);
    const q = await row();
    expect(q.deletedAt).not.toBeNull();
    expect(q.answerNotes).toBe(''); // the edit did not apply to a deleted question
    expect(await count('QUESTION_UPDATED')).toBe(0);
  });
});

describe('a review meets a delete', () => {
  it('review first: decided, then deleted', async () => {
    const r = await race(
      lockRow(pending.id),
      review(world.users.reviewer, 'APPROVED'),
      remove(world.users.admin),
    );
    expect([r.first.status, r.second.status]).toEqual([200, 204]);
    expect(await count('QUESTION_APPROVED')).toBe(1);
  });

  it('delete first: the review is a 404 and leaves no decision and no notification', async () => {
    const r = await race(
      lockRow(pending.id),
      remove(world.users.admin),
      review(world.users.reviewer, 'APPROVED'),
    );
    expect([r.first.status, r.second.status]).toEqual([204, 404]);
    expect(await count('QUESTION_APPROVED')).toBe(0);
    expect(await notificationsFor(world.users.authorAcme.id)).toBe(0);
    expect((await row()).status).toBe('PENDING');
  });
});

describe('two deletes of the same question', () => {
  it('exactly one deletes it; the other is a 404; the log has one QUESTION_DELETED', async () => {
    const r = await race(
      lockRow(pending.id),
      remove(world.users.admin),
      remove(world.users.authorAcme),
    );
    expect([r.first.status, r.second.status]).toEqual([204, 404]);
    expect(await count('QUESTION_DELETED')).toBe(1);
  });
});

describe('two admins restore the same deleted question', () => {
  it('one restores it; the other is a 404; the log has one QUESTION_RESTORED', async () => {
    await remove(world.users.admin)(); // delete it first (a plain, unraced delete)
    const restore = () =>
      request(app)
        .post(`/api/admin/questions/${pending.id}/restore`)
        .set('Cookie', cookieFor(world.users.admin.id));
    const r = await race(lockRow(pending.id), restore, restore);
    expect([r.first.status < 300, r.second.status]).toEqual([true, 404]);
    expect(await count('QUESTION_RESTORED')).toBe(1);
    expect((await row()).deletedAt).toBeNull();
  });
});
