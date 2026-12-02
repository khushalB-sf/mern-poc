/**
 * THE authorization policy: every "who may do what" rule in the API lives in this file and nowhere else
 * (T-34). The architecture-guard test fails if `actor.role` or `requireRole(` appears outside it.
 *
 * What a rule needs to know (the facts: author, status, grant) is read by the caller inside its
 * transaction, after the row lock, and handed in. This file never touches the database, so a decision can
 * never be made on a stale copy (T-33) and every rule is a pure function that a table can test.
 *
 * Order of checks, a contract (changing it leaks existence):
 *   1. visible?   no  -> hidden    (404, the same body as a row that does not exist)
 *   2. role/owner no  -> forbidden (403)
 *   3. state      no  -> conflict  (409, e.g. already reviewed)
 *
 * Not authorization, so not here: the user module's data invariants ("the last active admin cannot be
 * removed", "you cannot change your own role") act on the *target* user, not on what the caller may see.
 */
import type { RequestHandler } from 'express';
import { AppError, forbidden } from '../http/errors.js';
import type { QuestionStatus, Role } from '../generated/prisma/enums.js';

export interface Actor {
  id: string;
  role: Role;
}

/** The facts about a question that a rule needs. */
export interface QuestionFacts {
  authorId: string;
  status: QuestionStatus;
}

/** A decision that is not "allow". `null` means allow. */
export type Denial = { status: 403 | 404 | 409; code: string; message: string } | null;
const FORBIDDEN = (message?: string): Denial => ({
  status: 403,
  code: 'FORBIDDEN',
  message: forbidden(message).message,
});

/** Throws the denial as the HTTP error the API has always returned. */
export function enforce(denial: Denial): void {
  if (denial) throw new AppError(denial.status, denial.code, denial.message);
}

// ---------------------------------------------------------------------------------------------------
// Visibility: which rows a role may read. The SQL in question.repo.ts is BUILT from this table.
// ---------------------------------------------------------------------------------------------------

export interface Visibility {
  /** true: department grants do not limit this role. */
  everyDepartment: boolean;
  /** Which statuses may be read. "own" adds the actor's own questions at any status. */
  statuses: 'all' | 'approved' | 'approved-or-own';
}

const VISIBILITY: Record<Role, Visibility> = {
  USER: { everyDepartment: false, statuses: 'approved' },
  AUTHOR: { everyDepartment: false, statuses: 'approved-or-own' },
  REVIEWER: { everyDepartment: false, statuses: 'all' }, // they decide, so they must see what they decided
  ADMIN: { everyDepartment: true, statuses: 'all' },
};

export const visibilityOf = (actor: Actor): Visibility => VISIBILITY[actor.role];

/** Prisma `where` fragment for "a department this actor may use": grants apply unless the role sees every department. */
export const departmentGrantFilter = (actor: Actor) =>
  VISIBILITY[actor.role].everyDepartment ? {} : { grants: { some: { userId: actor.id } } };

/** Pickers (technology filter): true when the actor's departments do not narrow what they are offered. */
export const seesEveryDepartment = (actor: Actor) => VISIBILITY[actor.role].everyDepartment;

// ---------------------------------------------------------------------------------------------------
// Rules on one question
// ---------------------------------------------------------------------------------------------------

const isOwn = (actor: Actor, q: QuestionFacts) => q.authorId === actor.id;

/** An admin edits anything; an author edits their own; everyone else (reviewers included) is read-only. */
export const canEdit = (actor: Actor, q: QuestionFacts): Denial =>
  actor.role === 'ADMIN' || (actor.role === 'AUTHOR' && isOwn(actor, q)) ? null : FORBIDDEN();

/** The edit of anyone but an admin sends the question back to review. */
export const editNeedsReview = (actor: Actor) => actor.role !== 'ADMIN';

/**
 * Reviewers and admins decide. A reviewer never decides their own question (a role can change after a
 * question was written) and only while it is pending; an admin may decide any question again.
 */
export const canReview = (actor: Actor, q: QuestionFacts): Denial => {
  if (actor.role === 'ADMIN') return null;
  if (actor.role !== 'REVIEWER') return FORBIDDEN();
  if (isOwn(actor, q)) return FORBIDDEN('You cannot review your own question');
  if (q.status !== 'PENDING') {
    return { status: 409, code: 'NOT_PENDING', message: 'This question has already been reviewed' };
  }
  return null;
};

/** An admin deletes anything. Anyone else withdraws their own question until it is approved (approved questions are shared content). */
export const canDelete = (actor: Actor, q: QuestionFacts): Denial =>
  actor.role === 'ADMIN' || (isOwn(actor, q) && q.status !== 'APPROVED') ? null : FORBIDDEN();

/** An admin's new question needs no review. */
export const createdApproved = (actor: Actor) => actor.role === 'ADMIN';

/** The "to review" counter: reviewers count what others wrote, admins count everything pending, others have no queue. */
export const reviewQueue = (actor: Actor): 'none' | 'others' | 'all' =>
  actor.role === 'ADMIN' ? 'all' : actor.role === 'REVIEWER' ? 'others' : 'none';

// ---------------------------------------------------------------------------------------------------
// API keys (T-34)
// ---------------------------------------------------------------------------------------------------

/** What a key can be allowed to do. Adding one needs a migration too (the `api_key_scopes_check` constraint). */
export const KEY_SCOPES = ['questions:read', 'catalogue:read'] as const;
export type KeyScope = (typeof KEY_SCOPES)[number];

/**
 * Default-deny: the ONLY endpoints a key may call, and the scope each one needs. Everything else (every write,
 * /auth/*, /admin/*, the key routes themselves, the review counters) answers 403 to a key, so a new route is closed
 * to keys until someone adds it here. Keys: "METHOD path", `:id` for any id.
 */
export const KEY_ROUTES: Record<string, KeyScope> = {
  'GET /api/questions': 'questions:read',
  'GET /api/questions/:id': 'questions:read',
  'GET /api/questions/:id/history': 'questions:read',
  'GET /api/departments': 'catalogue:read',
  'GET /api/tags': 'catalogue:read',
};

// `:id` is a UUID and nothing looser. Express picks `/questions/summary` before `/questions/:id`, but this list looks only
// at the shape of the path: with `[^/]+` for the id, "summary" matched the id route and a key could read the review counters
// (found by the sweep over the whole manifest).
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const toPattern = (route: string) => {
  const [method, path] = route.split(' ') as [string, string];
  return { method, re: new RegExp(`^${path.replace(':id', UUID)}/?$`, 'i') };
};
const KEY_PATTERNS = Object.entries(KEY_ROUTES).map(([route, scope]) => ({
  ...toPattern(route),
  scope,
}));

/** May a key with these scopes make this request? Whatever the key may do, its owner's own rights still apply on top. */
export function keyMayCall(scopes: readonly string[], method: string, path: string): Denial {
  const hit = KEY_PATTERNS.find((p) => p.method === method && p.re.test(path));
  return hit && scopes.includes(hit.scope)
    ? null
    : FORBIDDEN('This API key may not call this endpoint');
}

/** Own keys, or any key for an admin. Someone else's key is "not found": its id is not something to confirm. */
export const canRevokeKey = (actor: Actor, key: { userId: string }): Denial =>
  actor.role === 'ADMIN' || key.userId === actor.id
    ? null
    : { status: 404, code: 'NOT_FOUND', message: 'API key not found' };

// ---------------------------------------------------------------------------------------------------
// Role gates for routes (no row involved, so safe to decide before the handler runs)
// ---------------------------------------------------------------------------------------------------

/** Route-level gates: the roles that may even try. Facts-dependent rules stay in the service. */
export const ROLE_GATES = {
  'question.create': ['AUTHOR', 'ADMIN'],
  admin: ['ADMIN'],
} as const satisfies Record<string, readonly Role[]>;

export type Gate = keyof typeof ROLE_GATES;

/** Express middleware for a gate. Run after authentication. */
export const requireGate =
  (gate: Gate): RequestHandler =>
  (req, _res, next) => {
    const roles: readonly Role[] = ROLE_GATES[gate];
    if (!req.user || !roles.includes(req.user.role)) throw forbidden();
    next();
  };
