/**
 * What the database actually promises (T-33). Every write in this API runs in a Prisma `$transaction`. These tests pin
 * down at which isolation level, and show in plain SQL what that level does and does NOT protect you from. That is the
 * reason the services take explicit locks (see docs/concurrency.md).
 */
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { addQuestion, buildWorld, makeDb, resetDb, type World } from './helpers.js';
import { testDatabaseUrl } from './testDb.js';

const db = makeDb();
let world: World;
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});

describe('the isolation level of our writes', () => {
  it('is READ COMMITTED: Postgres default, and what a Prisma interactive transaction uses', async () => {
    const level = await db.$transaction(
      async (tx) =>
        (await tx.$queryRaw<{ transaction_isolation: string }[]>`SHOW transaction_isolation`)[0]!
          .transaction_isolation,
    );
    expect(level).toBe('read committed');
  });

  it('a transaction sees what others commit between its own statements (a non-repeatable read)', async () => {
    const q = await addQuestion(db, world, {
      text: 'Original wording of the question',
      authorId: world.users.authorA.id,
    });
    const seen = await db.$transaction(async (tx) => {
      const first = await tx.question.findUniqueOrThrow({ where: { id: q.id } });
      await db.question.update({
        where: { id: q.id },
        data: { text: 'Someone else committed this meanwhile' },
      }); // another connection
      const second = await tx.question.findUniqueOrThrow({ where: { id: q.id } });
      return [first.text, second.text];
    });
    expect(seen).toEqual([
      'Original wording of the question',
      'Someone else committed this meanwhile',
    ]);
  });
});

describe('what READ COMMITTED does not protect you from: the lost update', () => {
  /** Two plain connections, no locks: both read PENDING, both decide, and the second silently overwrites the first. */
  it('two read-then-write transactions both succeed, and the second overwrites the first without noticing', async () => {
    const q = await addQuestion(db, world, {
      text: 'A pending question to decide',
      authorId: world.users.authorA.id,
      status: 'PENDING',
    });
    const a = new pg.Client({ connectionString: testDatabaseUrl() });
    const b = new pg.Client({ connectionString: testDatabaseUrl() });
    await Promise.all([a.connect(), b.connect()]);
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      const readA = await a.query('SELECT status FROM question WHERE id = $1', [q.id]);
      const readB = await b.query('SELECT status FROM question WHERE id = $1', [q.id]);
      expect([readA.rows[0].status, readB.rows[0].status]).toEqual(['PENDING', 'PENDING']); // both think it is theirs to decide
      await a.query(`UPDATE question SET status = 'APPROVED' WHERE id = $1`, [q.id]);
      await a.query('COMMIT');
      await b.query(`UPDATE question SET status = 'REJECTED' WHERE id = $1`, [q.id]); // no error, no warning
      await b.query('COMMIT');
    } finally {
      await a.end();
      await b.end();
    }
    expect((await db.question.findUniqueOrThrow({ where: { id: q.id } })).status).toBe('REJECTED'); // A's approval is gone
  });
});
