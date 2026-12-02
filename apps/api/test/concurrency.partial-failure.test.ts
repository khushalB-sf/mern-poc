/**
 * T-33: what a write that DIES HALFWAY leaves behind. A transaction either commits whole or rolls back whole; that is a
 * promise of Postgres plus our use of `$transaction`. To prove it for every write that touches more than one row, a
 * trigger makes a LATER write in the same transaction fail for real (an audit row, a notification), then we compare the
 * database before and after. Nothing may remain, and the very same request must succeed once the fault is gone.
 */
import pg from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addQuestion,
  buildWorld,
  cookieFor,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';
import { testDatabaseUrl } from './testDb.js';

const db = makeDb();
const { app } = makeApp(db, {
  RATE_LIMIT_API_PER_MIN: '100000',
  RATE_LIMIT_OTHER_PER_MIN: '100000',
});
let world: World;
const admin = () => cookieFor(world.users.admin.id);
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});

/** DDL goes through a plain connection (the lint rules forbid building SQL strings through Prisma). */
async function ddl(sql: string) {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}
const BOOM = `CREATE OR REPLACE FUNCTION t33_boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected fault'; END $$ LANGUAGE plpgsql`;
const failOnAudit = (type: string) =>
  `${BOOM}; CREATE TRIGGER t33_fault BEFORE INSERT ON audit_event FOR EACH ROW WHEN (NEW.type = '${type}') EXECUTE FUNCTION t33_boom()`;
const FAIL_ON_NOTIFICATION = `${BOOM}; CREATE TRIGGER t33_fault BEFORE INSERT ON notification FOR EACH ROW EXECUTE FUNCTION t33_boom()`;
afterEach(() =>
  ddl(
    'DROP TRIGGER IF EXISTS t33_fault ON audit_event; DROP TRIGGER IF EXISTS t33_fault ON notification',
  ),
);

/** Everything a write could touch, as one comparable value. */
async function snapshot() {
  const [questions, grants, users, departments, tags, links, audit, notifications, tokens] =
    await Promise.all([
      db.question.findMany({
        orderBy: { id: 'asc' },
        include: { tags: { orderBy: { tagId: 'asc' } } },
      }),
      db.departmentGrant.findMany({ orderBy: [{ userId: 'asc' }, { departmentId: 'asc' }] }),
      db.appUser.findMany({ orderBy: { id: 'asc' } }),
      db.department.findMany({ orderBy: { id: 'asc' } }),
      db.tag.findMany({ orderBy: { id: 'asc' } }),
      db.departmentTag.findMany({ orderBy: [{ departmentId: 'asc' }, { tagId: 'asc' }] }),
      db.auditEvent.count(),
      db.notification.count(),
      db.refreshToken.findMany({ orderBy: { id: 'asc' }, select: { id: true, revokedAt: true } }),
    ]);
  return { questions, grants, users, departments, tags, links, audit, notifications, tokens };
}

/** Runs `request` with the fault armed, then again after it is removed. */
async function expectNothingLeft(
  fault: string,
  attempt: () => Promise<request.Response>,
  success: number,
) {
  const before = await snapshot();
  await ddl(fault);
  const failed = await attempt();
  expect(failed.status).toBe(500); // an injected database error is an internal error, never a half answer
  expect(await snapshot()).toEqual(before); // ...and the database is exactly as it was
  await ddl(
    'DROP TRIGGER IF EXISTS t33_fault ON audit_event; DROP TRIGGER IF EXISTS t33_fault ON notification',
  );
  expect((await attempt()).status).toBe(success); // the same request now works: nothing is stuck or half-done
}

describe('questions', () => {
  let pending: { id: string };
  beforeEach(async () => {
    pending = await addQuestion(db, world, {
      text: 'Explain optimistic locking with an example',
      authorId: world.users.authorAcme.id,
      departmentId: world.acme.id,
      status: 'PENDING',
      tags: ['technology:react'],
    });
  });

  it('a review whose notification cannot be written: no decision, no audit row, no notification', async () => {
    await expectNothingLeft(
      FAIL_ON_NOTIFICATION,
      () =>
        request(app)
          .post(`/api/questions/${pending.id}/review`)
          .set('Cookie', cookieFor(world.users.reviewer.id))
          .send({ decision: 'APPROVED', note: '' }),
      200,
    );
  });

  it('an edit of text AND tags whose audit row cannot be written: neither the text nor the tags changed', async () => {
    await expectNothingLeft(
      failOnAudit('QUESTION_UPDATED'),
      () =>
        request(app)
          .patch(`/api/questions/${pending.id}`)
          .set('Cookie', cookieFor(world.users.authorAcme.id))
          .send({
            text: 'Explain optimistic locking and give a counter-example',
            tags: ['technology:nodejs'],
          }),
      200,
    );
  });

  it('a delete whose audit row cannot be written: the question is not deleted', async () => {
    await expectNothingLeft(
      failOnAudit('QUESTION_DELETED'),
      () => request(app).delete(`/api/questions/${pending.id}`).set('Cookie', admin()),
      204,
    );
  });

  it('a create whose audit row cannot be written: no question row and no tag links', async () => {
    await expectNothingLeft(
      failOnAudit('QUESTION_CREATED'),
      () =>
        request(app)
          .post('/api/questions')
          .set('Cookie', cookieFor(world.users.authorAcme.id))
          .send({ text: 'A fresh question that must roll back', tags: ['technology:react'] }),
      201,
    );
  });
});

describe('users', () => {
  it('setting grants whose audit row cannot be written: the grants are exactly as before', async () => {
    await expectNothingLeft(
      failOnAudit('USER_CLIENTS_CHANGED'),
      () =>
        request(app)
          .put(`/api/admin/users/${world.users.plainAcme.id}/departments`)
          .set('Cookie', admin())
          .send({ departmentIds: [world.globex.id] }),
      200,
    );
  });

  it('creating a user with grants whose audit row cannot be written: no user and no grants', async () => {
    await expectNothingLeft(
      failOnAudit('USER_CREATED'),
      () =>
        request(app)
          .post('/api/admin/users')
          .set('Cookie', admin())
          .send({
            email: 'new.person@test.dev',
            name: 'New',
            password: 'a-long-password',
            role: 'REVIEWER',
            departmentIds: [world.acme.id],
          }),
      201,
    );
  });

  it('deleting a user whose audit row cannot be written: the user is live and their sessions are NOT revoked', async () => {
    await expectNothingLeft(
      failOnAudit('USER_DELETED'),
      () =>
        request(app).delete(`/api/admin/users/${world.users.authorA.id}`).set('Cookie', admin()),
      204,
    );
  });
});

describe('departments and technologies', () => {
  it('deleting a department whose audit row cannot be written: still live, and its technologies are NOT archived', async () => {
    await expectNothingLeft(
      failOnAudit('CLIENT_DELETED'),
      () => request(app).delete(`/api/admin/departments/${world.acme.id}`).set('Cookie', admin()),
      204,
    );
  });

  it('adding a NEW technology (create tag, audit, link, audit) that fails at the last step: no tag and no link remain', async () => {
    await expectNothingLeft(
      failOnAudit('TAG_LINKED'),
      () =>
        request(app)
          .post(`/api/admin/departments/${world.globex.id}/technologies`)
          .set('Cookie', admin())
          .send({ label: 'Elixir' }),
      201,
    );
  });
});
