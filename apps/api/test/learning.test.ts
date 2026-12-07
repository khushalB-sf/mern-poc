/**
 * T-29: the "Learning module" tag category and the 201 curriculum questions.
 *
 * What these tests protect:
 *   - the catalogue, the migration SQL and the question data agree (one list, four places);
 *   - the migration is idempotent, and the REAL fresh-database order (migration, then seed) does not collide;
 *   - a new tag category needs no parser or UI change (we filter by it through the real API and expect it to work);
 *   - every role, including a user with no grants, can read the curriculum questions.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seed } from '../src/seed/seed.js';
import { addLearningQuestions } from '../src/seed/learning.js';
import { CATEGORIES } from '../src/seed/data.js';
import { LEARNING_CATEGORY, LEARNING_MODULES, moduleLabel } from '../src/seed/learning201.js';
import { LEARNING_QUESTIONS } from '../src/seed/learning201.questions.js';
import { cookieFor, ensureSession, makeApp, makeDb, resetDb } from './helpers.js';
import { testDatabaseUrl } from './testDb.js';

const db = makeDb();
const { app } = makeApp(db, { RATE_LIMIT_API_PER_MIN: '100000' });
afterAll(() => db.$disconnect());

const MIGRATION = readFileSync(
  new URL(
    '../prisma/migrations/20261202090000_learning_module_tags/migration.sql',
    import.meta.url,
  ),
  'utf8',
);
/** Runs the migration file exactly as written. The `pg` driver's simple-query mode takes the whole multi-statement file. */
const runMigration = async () => {
  const client = new pg.Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await client.query(MIGRATION);
  } finally {
    await client.end();
  }
};
const learningTagCount = () =>
  db.tag.count({ where: { category: { slug: LEARNING_CATEGORY.slug } } });
const learningCategoryCount = () =>
  db.tagCategory.count({ where: { slug: LEARNING_CATEGORY.slug } });

describe('the catalogue', () => {
  it('has the 43 modules of the 201 path: 16 + 18 + 9, ids 1.1 to 3.9, no duplicates', () => {
    expect(LEARNING_MODULES).toHaveLength(43);
    const ids = LEARNING_MODULES.map((m) => m.id);
    expect(new Set(ids).size).toBe(43);
    const count = (stage: number) => LEARNING_MODULES.filter((m) => m.stage === stage).length;
    expect([count(1), count(2), count(3)]).toEqual([16, 18, 9]);
    const range = (n: number, stage: number) =>
      Array.from({ length: n }, (_, i) => `${stage}.${i + 1}`);
    expect(ids).toEqual([...range(16, 1), ...range(18, 2), ...range(9, 3)]); // in order, none missing
  });

  it('every module id is a valid tag value (the existing tag syntax already allows it: no parser change)', () => {
    // The same pattern the API uses for "category:value" (apps/api/src/modules/tags/tags.ts).
    const tag = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9.-]*$/;
    for (const m of LEARNING_MODULES) expect(`${LEARNING_CATEGORY.slug}:${m.id}`).toMatch(tag);
  });
});

describe('the migration agrees with the catalogue', () => {
  it('inserts exactly the catalogue: same values, same labels, same category', () => {
    const rows = [...MIGRATION.matchAll(/^\s*\('([\d.]+)', '([^']+)'\)/gm)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(rows).toEqual(LEARNING_MODULES.map((m) => [m.id, moduleLabel(m)]));
    expect(MIGRATION).toContain(`'${LEARNING_CATEGORY.slug}', '${LEARNING_CATEGORY.name}'`);
  });

  it('every insert ignores a row that is already there', () => {
    expect(MIGRATION.match(/ON CONFLICT/g)).toHaveLength(2);
  });

  it('can run twice, and on top of the seed, without changing anything or failing', async () => {
    await resetDb(db);
    await runMigration();
    expect([await learningCategoryCount(), await learningTagCount()]).toEqual([1, 43]);
    await runMigration();
    await runMigration();
    expect([await learningCategoryCount(), await learningTagCount()]).toEqual([1, 43]);
  });
});

describe('the question data', () => {
  it('has three questions for every module, no more, no fewer', () => {
    const per = new Map<string, number>();
    for (const q of LEARNING_QUESTIONS) per.set(q.module, (per.get(q.module) ?? 0) + 1);
    expect([...per.keys()].sort()).toEqual(LEARNING_MODULES.map((m) => m.id).sort());
    for (const [module, n] of per) expect(n, `module ${module}`).toBe(3);
    expect(LEARNING_QUESTIONS).toHaveLength(129);
  });

  it('every question is valid for the API: unique text, within the length limits, no blank or NUL', () => {
    const texts = new Set<string>();
    for (const q of LEARNING_QUESTIONS) {
      expect(q.text.trim().length, q.text).toBeGreaterThan(10);
      expect(q.text.length).toBeLessThanOrEqual(1000);
      expect(q.notes.trim()).not.toBe('');
      expect(q.notes.length).toBeLessThanOrEqual(10_000);
      expect(q.text + q.notes).not.toContain('\u0000');
      expect(texts.has(q.text), `duplicate: ${q.text}`).toBe(false);
      texts.add(q.text);
    }
  });
});

describe('the real fresh-database order: migration first, THEN the seed', () => {
  // This is the trap. If the seed did a plain `tagCategory.create` for the learning category, it would collide with
  // the row the migration already inserted. The test does exactly what a fresh `docker compose up` does.
  beforeEach(async () => {
    await resetDb(db);
  });

  it('the seed does not collide with the migration, and nothing is duplicated', async () => {
    await runMigration(); // what `prisma migrate deploy` just did
    const r = await seed(db, { password: 'Passw0rd!demo', questionCount: 20 });
    expect(r.learning).toBe(129);
    expect([await learningCategoryCount(), await learningTagCount()]).toEqual([1, 43]);
  });

  it('the seed also works when the migration has NOT created the category (empty tag tables)', async () => {
    const r = await seed(db, { password: 'Passw0rd!demo', questionCount: 20 });
    expect(r.learning).toBe(129);
    expect([await learningCategoryCount(), await learningTagCount()]).toEqual([1, 43]);
  });

  it('the curriculum questions are older than every other question, so they never bury the demo ones', async () => {
    await seed(db, { password: 'Passw0rd!demo', questionCount: 20 });
    const learning = await db.question.aggregate({
      where: { tags: { some: { tag: { category: { slug: 'learning-module' } } } } },
      _max: { createdAt: true },
    });
    const rest = await db.question.aggregate({
      where: { tags: { none: { tag: { category: { slug: 'learning-module' } } } } },
      _min: { createdAt: true },
    });
    expect(learning._max.createdAt!.getTime()).toBeLessThan(rest._min.createdAt!.getTime());
  });
});

describe('adding the curriculum to an existing database (the standalone command)', () => {
  // An existing database was seeded BEFORE this feature: it has the normal taxonomy and an author, no learning data.
  beforeEach(async () => {
    await resetDb(db);
    for (const c of CATEGORIES.filter((c) => c.slug !== 'technology')) {
      const cat = await db.tagCategory.create({ data: { slug: c.slug, name: c.name } });
      await db.tag.createMany({
        data: c.tags.map(([value, label]) => ({ categoryId: cat.id, value, label })),
      });
    }
    await db.appUser.create({
      data: {
        email: 'isabella.nguyen@mailinator.com',
        name: 'Isabella',
        role: 'AUTHOR',
        passwordHash: 'x',
      },
    });
  });
  const learningQuestions = () =>
    db.question.count({
      where: { tags: { some: { tag: { category: { slug: 'learning-module' } } } } },
    });

  it('creates the tags and all 129 questions on a database that had neither', async () => {
    expect(await learningTagCount()).toBe(0);
    expect(await addLearningQuestions(db)).toEqual({ created: 129, skipped: 0 });
    expect([await learningTagCount(), await learningQuestions()]).toEqual([43, 129]);
  });

  it('is idempotent: running it again adds nothing and changes nothing', async () => {
    await addLearningQuestions(db);
    expect(await addLearningQuestions(db)).toEqual({ created: 0, skipped: 129 });
    expect([await learningTagCount(), await learningQuestions()]).toEqual([43, 129]);
  });

  it('never brings back a question an admin deleted', async () => {
    await addLearningQuestions(db);
    const text = LEARNING_QUESTIONS[0]!.text;
    await db.question.updateMany({ where: { text }, data: { deletedAt: new Date() } }); // soft delete
    expect(await addLearningQuestions(db)).toEqual({ created: 0, skipped: 129 });
    expect(await db.question.count({ where: { text } })).toBe(1); // still just the deleted row
  });

  it('writes each question and its audit event together, like a question created through the API', async () => {
    await addLearningQuestions(db);
    const events = await db.auditEvent.count({ where: { type: 'QUESTION_CREATED' } });
    expect(events).toBe(129);
  });

  it('says clearly what is missing instead of half-adding', async () => {
    await db.tag.deleteMany({ where: { category: { slug: 'type' } } });
    await expect(addLearningQuestions(db)).rejects.toThrow(/does not exist/);
  });
});

describe('who can read them, and the filter works through the real API', () => {
  const get = (userId: string, path: string) =>
    request(app).get(path).set('Cookie', cookieFor(userId));

  const as = async (email: string) => {
    const u = await db.appUser.findUniqueOrThrow({ where: { email } });
    await ensureSession(db, u.id).catch(() => undefined);
    return u.id;
  };

  beforeEach(async () => {
    await resetDb(db);
    await seed(db, { password: 'Passw0rd!demo', questionCount: 10 });
  });

  it.each([
    ['a read-only user with no department', 'noah.fischer@mailinator.com'],
    ['a read-only user with one department', 'emma.brooks@mailinator.com'],
    ['an author with no department', 'chloe.martin@mailinator.com'],
    ['a reviewer', 'rohan.verma@mailinator.com'],
    ['the admin', 'priya.sharma@mailinator.com'],
  ])('%s sees all three questions of a module, found by the module tag', async (_who, email) => {
    const res = await get(await as(email), '/api/questions?tags=learning-module:1.8&limit=50');
    expect(res.status).toBe(200); // not 400: the tag parser accepted the new category as it is
    expect(res.body.page.total).toBe(3);
    for (const item of res.body.items) {
      expect(item.status).toBe('APPROVED');
      expect(item.department).toBeNull();
      expect(item.tags).toContainEqual({ category: 'learning-module', value: '1.8' });
    }
  });

  it('modules combine with the other filters, and a keyword search finds them', async () => {
    const id = await as('noah.fischer@mailinator.com');
    const both = await get(
      id,
      '/api/questions?tags=learning-module:1.8,learning-module:1.11&limit=50',
    );
    expect(both.body.page.total).toBe(6); // OR within a category
    const withType = await get(
      id,
      '/api/questions?tags=learning-module:3.9,type:behavioural&limit=50',
    );
    expect(withType.body.page.total).toBe(3);
    const word = await get(id, '/api/questions?q=idempotency+key&tags=learning-module:2.5');
    expect(word.body.page.total).toBeGreaterThan(0);
  });

  it('an unknown module is a clean 400, like any unknown tag', async () => {
    const res = await get(
      await as('noah.fischer@mailinator.com'),
      '/api/questions?tags=learning-module:9.9',
    );
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('UNKNOWN_TAG');
  });

  it('GET /tags lists the 43 modules in numeric order: 1.2 before 1.10, not after', async () => {
    const res = await get(await as('noah.fischer@mailinator.com'), '/api/tags');
    const cat = res.body.categories.find((c: { slug: string }) => c.slug === 'learning-module');
    expect(cat.name).toBe('Learning module');
    expect(cat.tags.map((t: { value: string }) => t.value)).toEqual(
      LEARNING_MODULES.map((m) => m.id),
    );
  });
});
