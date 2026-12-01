import type { Db } from '../db/prisma.js';
import { LEARNING_CATEGORY, LEARNING_MODULES, moduleLabel } from './learning201.js';
import { LEARNING_QUESTIONS } from './learning201.questions.js';

/** The author of the curriculum questions: an existing author who may write about any department. */
const DEFAULT_AUTHOR = 'isabella.nguyen@mailinator.com';
/** Same start date as the generated seed, so these sit BEFORE it: older, i.e. at the bottom of "newest first". */
const BASE = Date.UTC(2026, 0, 1);

/**
 * Makes sure the "Learning module" category and its 43 tags exist, and returns "learning-module:1.8" -> tag id.
 * Find-or-create (upsert), never a plain create: on a FRESH database the migration has already inserted them, then
 * the seed calls this, and a plain create would hit the unique constraint. On a database where an admin renamed a
 * tag label we leave the label alone (upsert with an empty update).
 */
export async function ensureLearningTags(db: Db): Promise<Map<string, string>> {
  const category = await db.tagCategory.upsert({
    where: { slug: LEARNING_CATEGORY.slug },
    create: { ...LEARNING_CATEGORY },
    update: {},
  });
  const ids = new Map<string, string>();
  for (const m of LEARNING_MODULES) {
    const tag = await db.tag.upsert({
      where: { categoryId_value: { categoryId: category.id, value: m.id } },
      create: { categoryId: category.id, value: m.id, label: moduleLabel(m) },
      update: {},
    });
    ids.set(`${LEARNING_CATEGORY.slug}:${m.id}`, tag.id);
  }
  return ids;
}

export interface LearningResult {
  created: number;
  /** Already there (same text), so left alone: this is what makes the function safe to run again. */
  skipped: number;
}

/**
 * Adds the curriculum's interview questions. Idempotent: a question whose exact text already exists (even one an
 * admin soft-deleted) is skipped, so running it twice, or on a database that already has some of them, is harmless.
 * They are global (no department) and already APPROVED so every role can read them, and there is no randomness here,
 * so adding them never changes any other seeded question.
 */
export async function addLearningQuestions(
  db: Db,
  { authorEmail = DEFAULT_AUTHOR }: { authorEmail?: string } = {},
): Promise<LearningResult> {
  const author =
    (await db.appUser.findUnique({ where: { email: authorEmail }, select: { id: true } })) ??
    (await db.appUser.findFirst({
      where: { role: { in: ['AUTHOR', 'ADMIN'] }, deletedAt: null, active: true },
      orderBy: { email: 'asc' },
      select: { id: true },
    }));
  if (!author) throw new Error('No author or admin account exists to own the curriculum questions');

  const learningTags = await ensureLearningTags(db);
  // type:* and seniority:* come from the normal taxonomy; resolve them by slug + value.
  const others = await db.tag.findMany({
    where: { category: { slug: { in: ['type', 'seniority'] } } },
    select: { id: true, value: true, category: { select: { slug: true } } },
  });
  const tagId = new Map<string, string>(learningTags);
  for (const t of others) tagId.set(`${t.category.slug}:${t.value}`, t.id);
  const need = (key: string) => {
    const id = tagId.get(key);
    if (!id) throw new Error(`Tag "${key}" does not exist; cannot add the curriculum questions`);
    return id;
  };

  let created = 0;
  let skipped = 0;
  for (const [i, q] of LEARNING_QUESTIONS.entries()) {
    if (await db.question.findFirst({ where: { text: q.text }, select: { id: true } })) {
      skipped++;
      continue;
    }
    const at = new Date(BASE - (i + 1) * 60_000);
    // A question and its audit event commit together or not at all, exactly like a question created through the API.
    await db.$transaction(async (tx) => {
      const row = await tx.question.create({
        data: {
          text: q.text,
          answerNotes: q.notes,
          authorId: author.id,
          status: 'APPROVED',
          createdAt: at,
          updatedAt: at,
          tags: {
            create: [`learning-module:${q.module}`, `type:${q.type}`, `seniority:${q.level}`].map(
              (k) => ({ tagId: need(k) }),
            ),
          },
        },
        select: { id: true },
      });
      await tx.auditEvent.create({
        data: {
          type: 'QUESTION_CREATED',
          actorId: author.id,
          questionId: row.id,
          at,
          payload: { text: q.text, seeded: true },
        },
      });
    });
    created++;
  }
  return { created, skipped };
}
