import type { Logger } from 'pino';
import type { InputJsonValue } from '../../generated/prisma/internal/prismaNamespace.js';
import type { Db } from '../../db/prisma.js';
import { AppError, notFound } from '../../http/errors.js';
import { claimKey, releaseKey, storeResult, type Idem } from '../../http/idempotency.js';
import {
  canDelete,
  canEdit,
  canReview,
  createdApproved,
  departmentGrantFilter,
  editNeedsReview,
  enforce,
} from '../../policy/index.js';
import type { Notifier, NotifyJob } from '../../queue.js';
import { listHistory, recordAudit } from '../audit/audit.repo.js';
import { resolveTagIds } from '../tags/tags.js';
import type { AuthUser } from '../../types/express.js';
import {
  findSimilarQuestions,
  lockQuestionText,
  getVisibleQuestion,
  insertQuestion,
  lockQuestion,
  setReviewDecision,
  softDeleteQuestion,
  updateQuestionRow,
  type QuestionView,
  type SimilarQuestion,
} from './question.repo.js';

/** Trigram similarity at or above which a new question counts as a duplicate (ADR-007). */
export const DUPLICATE_THRESHOLD = 0.6;

export interface CreateInput {
  text: string;
  answerNotes: string;
  departmentId?: string | undefined;
  tags: string[];
  confirmNotDuplicate: boolean;
}

export interface PatchInput {
  text?: string | undefined;
  answerNotes?: string | undefined;
  tags?: string[] | undefined;
  expectedUpdatedAt?: string | undefined;
  /** Save even though it looks like another question (like on create). */
  confirmNotDuplicate?: boolean | undefined;
}

export async function createQuestion(
  db: Db,
  log: Logger,
  actor: AuthUser,
  input: CreateInput,
  idem?: Idem,
): Promise<{ question: QuestionView; replayed: boolean }> {
  if (input.departmentId) {
    // Ungranted (or deleted) looks exactly like nonexistent: no department-existence oracle. Admins need no grant.
    const department = await db.department.findFirst({
      where: {
        id: input.departmentId,
        deletedAt: null,
        ...departmentGrantFilter(actor),
      },
      select: { id: true },
    });
    if (!department) throw notFound('Department not found');
  }
  const tagIds = await resolveTagIds(db, input.tags, [], input.departmentId ?? null);

  // The duplicate check runs inside the transaction, after taking a lock on this text, so two people saving
  // the same question at the same moment cannot both pass it. Compared only against questions this actor
  // can see (IMP-04).
  // With an Idempotency-Key the claim comes first, in this same transaction: a retry of a create that succeeded replays the stored
  // answer instead of being refused as a duplicate of itself (T-42).
  const outcome = await db.$transaction(
    async (
      tx,
    ): Promise<
      { replay: QuestionView } | { duplicate: SimilarQuestion[] } | { question: QuestionView }
    > => {
      const stored = idem && (await claimKey(tx, idem));
      if (stored) {
        // A replay answers with the question as the caller may see it NOW, exactly like a GET: if it has since been deleted or
        // hidden from them that is a 404, not a copy kept from earlier (QA F1). Only the id was stored.
        const replay = await getVisibleQuestion(tx, actor, stored.id);
        if (!replay) throw notFound('Question not found');
        return { replay };
      }
      await lockQuestionText(tx, input.text);
      const matches = await findSimilarQuestions(tx, actor, input.text, DUPLICATE_THRESHOLD);
      if (matches.length > 0 && !input.confirmNotDuplicate) {
        // Refused, nothing changed: give the key back so the same form can resubmit with "this is not a duplicate".
        if (idem) await releaseKey(tx, idem);
        return { duplicate: matches };
      }

      const created = await insertQuestion(tx, {
        text: input.text,
        answerNotes: input.answerNotes,
        authorId: actor.id,
        departmentId: input.departmentId ?? null,
        tagIds,
        approvedBy: createdApproved(actor) ? actor.id : undefined,
      });
      if (matches.length > 0) {
        await recordAudit(tx, log, {
          type: 'DUPLICATE_OVERRIDDEN',
          actorId: actor.id,
          questionId: created,
          payload: { matches },
        });
      }
      await recordAudit(tx, log, {
        type: 'QUESTION_CREATED',
        actorId: actor.id,
        questionId: created,
        // The audit key stays `clientId` on purpose (T-32 decision 4): the log is append-only, so old rows use it.
        payload: { text: input.text, clientId: input.departmentId ?? null, tags: input.tags },
      });
      const question = (await getVisibleQuestion(tx, actor, created))!;
      if (idem) await storeResult(tx, idem, { id: created });
      return { question };
    },
  );
  if ('replay' in outcome) return { question: outcome.replay, replayed: true };
  if ('duplicate' in outcome) return rejectDuplicate(db, log, actor, input.text, outcome.duplicate);
  return { question: outcome.question, replayed: false };
}

/** The refusal is committed on its own, after the transaction rolled back: the attempt must leave a trace (AUD-01). */
async function rejectDuplicate(
  db: Db,
  log: Logger,
  actor: AuthUser,
  text: string,
  matches: SimilarQuestion[],
): Promise<never> {
  await recordAudit(db, log, {
    type: 'DUPLICATE_REJECTED',
    actorId: actor.id,
    payload: { text, matches },
  });
  throw new AppError(409, 'DUPLICATE_SUSPECTED', 'A very similar question already exists', {
    matches,
  });
}

const tagKeys = (q: QuestionView) => q.tags.map((t) => `${t.category}:${t.value}`).sort();

export async function updateQuestion(
  db: Db,
  log: Logger,
  actor: AuthUser,
  id: string,
  patch: PatchInput,
): Promise<QuestionView> {
  const outcome = await db.$transaction(async (tx) => {
    await lockQuestion(tx, id);
    // 1. Visibility first: a question the actor cannot see is a plain 404, never a 403.
    const current = await getVisibleQuestion(tx, actor, id);
    if (!current) throw notFound('Question not found');

    // 2. Then the policy: role and ownership (src/policy).
    enforce(canEdit(actor, { authorId: current.author.id, status: current.status }));

    // 3. Then freshness: the question must be what the editor was looking at (a lost update is a 409).
    if (
      patch.expectedUpdatedAt !== undefined &&
      new Date(patch.expectedUpdatedAt).getTime() !== current.updatedAt.getTime()
    ) {
      throw new AppError(
        409,
        'EDIT_CONFLICT',
        'Someone else changed this question while you were editing it. Reload to see their version.',
      );
    }

    const changes: Record<string, { from: InputJsonValue; to: InputJsonValue }> = {};
    if (patch.text !== undefined && patch.text !== current.text) {
      changes.text = { from: current.text, to: patch.text };
    }
    if (patch.answerNotes !== undefined && patch.answerNotes !== current.answerNotes) {
      changes.answerNotes = { from: current.answerNotes, to: patch.answerNotes };
    }
    let tagIds: string[] | undefined;
    if (patch.tags !== undefined) {
      tagIds = await resolveTagIds(
        tx,
        patch.tags,
        tagKeys(current),
        current.department?.id ?? null,
      );
      const next = [...new Set(patch.tags)].sort();
      if (next.join() !== tagKeys(current).join()) {
        changes.tags = { from: tagKeys(current), to: next };
      }
    }
    if (Object.keys(changes).length === 0) return { done: current }; // no-op edit: nothing to record

    // A new wording is checked like a new question (same lock, same rule), but never against itself.
    let overridden: SimilarQuestion[] = [];
    if (changes.text && patch.text !== undefined) {
      await lockQuestionText(tx, patch.text);
      const matches = await findSimilarQuestions(tx, actor, patch.text, DUPLICATE_THRESHOLD, 5, id);
      if (matches.length > 0 && !patch.confirmNotDuplicate) return { duplicate: matches };
      overridden = matches;
    }

    await updateQuestionRow(tx, id, {
      text: patch.text,
      answerNotes: patch.answerNotes,
      tagIds: changes.tags ? tagIds : undefined,
      resubmit: editNeedsReview(actor),
    });
    if (overridden.length > 0) {
      await recordAudit(tx, log, {
        type: 'DUPLICATE_OVERRIDDEN',
        actorId: actor.id,
        questionId: id,
        payload: { matches: overridden },
      });
    }
    await recordAudit(tx, log, {
      type: 'QUESTION_UPDATED',
      actorId: actor.id,
      questionId: id,
      payload: { changes },
    });
    return { done: (await getVisibleQuestion(tx, actor, id))! };
  });
  if ('duplicate' in outcome) {
    await rejectDuplicate(db, log, actor, patch.text!, outcome.duplicate ?? []);
  }
  return outcome.done!;
}

export interface ReviewInput {
  decision: 'APPROVED' | 'REJECTED';
  note: string;
}

/**
 * Reviewer decision on a PENDING question; an admin may also overturn an earlier decision.
 * Same order as edits: visibility (404), role (403), state (409).
 */
export async function reviewQuestion(
  db: Db,
  log: Logger,
  actor: AuthUser,
  id: string,
  input: ReviewInput,
  idem?: Idem,
  notifier?: Notifier,
): Promise<{ question: QuestionView; replayed: boolean }> {
  let toNotify: NotifyJob | undefined;
  const result = await db.$transaction(async (tx) => {
    // A retry of a review that went through is answered with that review's result, not with "already reviewed" (T-42).
    const stored = idem && (await claimKey(tx, idem));
    if (stored) {
      // Not a free read of an old answer: the caller must still see this question and still be allowed to review it (QA F1).
      // `PENDING` because the decision is already made; what is asked is whether this person may make one at all.
      const seen = await getVisibleQuestion(tx, actor, id);
      if (!seen) throw notFound('Question not found');
      enforce(canReview(actor, { authorId: seen.author.id, status: 'PENDING' }));
      return { question: seen, replayed: true };
    }
    await lockQuestion(tx, id); // two reviewers deciding at once: the second sees the first's result
    const current = await getVisibleQuestion(tx, actor, id);
    if (!current) throw notFound('Question not found');
    enforce(canReview(actor, { authorId: current.author.id, status: current.status }));

    const note = input.note || null;
    await setReviewDecision(tx, id, {
      status: input.decision,
      note,
      reviewerId: actor.id,
      updatedAt: current.updatedAt,
    });
    // Tell the author (not a reviewer who is deciding their own, which only an admin may do).
    if (current.author.id !== actor.id) {
      const n: NotifyJob = {
        userId: current.author.id,
        type: input.decision === 'APPROVED' ? 'QUESTION_APPROVED' : 'QUESTION_REJECTED',
        questionId: id,
      };
      // Without a queue the row is part of the transaction (decision, audit row and notification commit together or not at all).
      // With one it is added AFTER the commit, below: a job added here and then rolled back would deliver news of a decision that never happened.
      if (notifier) toNotify = n;
      else await tx.notification.create({ data: n });
    }
    await recordAudit(tx, log, {
      type: input.decision === 'APPROVED' ? 'QUESTION_APPROVED' : 'QUESTION_REJECTED',
      actorId: actor.id,
      questionId: id,
      payload: { note },
    });
    const question = (await getVisibleQuestion(tx, actor, id))!;
    if (idem) await storeResult(tx, idem, { id });
    return { question, replayed: false };
  });
  // Committed. The cost of the queue is this window: a crash between the commit and the line below loses the notification (T-45,
  // docs/201). If Redis cannot be reached the row is inserted directly: a review never fails, or loses its notification, because of the queue.
  if (notifier && toNotify) {
    try {
      const { question: decided } = result;
      await notifier.enqueue(toNotify, `${id}-${decided.updatedAt.getTime()}`);
    } catch (err) {
      log.error({ err }, 'notification queue unavailable: inserting the notification directly');
      await db.notification.create({ data: toNotify });
    }
  }
  return result;
}

/** Soft delete (admin: any question; author: their own until approved): it vanishes from every list and lookup, its history is kept. */
export async function deleteQuestion(db: Db, log: Logger, actor: AuthUser, id: string) {
  await db.$transaction(async (tx) => {
    await lockQuestion(tx, id);
    const current = await getVisibleQuestion(tx, actor, id);
    if (!current) throw notFound('Question not found');
    enforce(canDelete(actor, { authorId: current.author.id, status: current.status }));
    await softDeleteQuestion(tx, id);
    await recordAudit(tx, log, {
      type: 'QUESTION_DELETED',
      actorId: actor.id,
      questionId: id,
      payload: { text: current.text },
    });
  });
}

export async function questionHistory(db: Db, actor: AuthUser, id: string) {
  if (!(await getVisibleQuestion(db, actor, id))) throw notFound('Question not found');
  return listHistory(db, id);
}
