import type { Logger } from 'pino';
import { Prisma } from '../../generated/prisma/client.js';
import type { Role, UserStatus } from '../../generated/prisma/enums.js';
import type { InputJsonValue } from '../../generated/prisma/internal/prismaNamespace.js';
import type { Db, Queryable } from '../../db/prisma.js';
import { AppError, badRequest, forbidden, notFound } from '../../http/errors.js';
import { encodeCursor } from '../../http/cursor.js';
import { recordAudit } from '../audit/audit.repo.js';
import { revokeKeysOf } from '../keys/keys.js';
import { hashPassword } from '../auth/password.js';
import type { AuthUser } from '../../types/express.js';
import { isUnique } from './unique.js';

// Everything here ignores soft-deleted users and departments, so a deleted record behaves like a missing one.
const userSelect = {
  id: true,
  email: true,
  name: true,
  role: true,
  active: true,
  status: true,
  grants: {
    where: { department: { deletedAt: null } },
    select: { department: { select: { id: true, name: true } } },
  },
} satisfies Prisma.AppUserSelect;

type UserRow = Prisma.AppUserGetPayload<{ select: typeof userSelect }>;

const toAdminUser = (u: UserRow) => {
  const departments = u.grants
    .map((g) => g.department)
    .sort((a, b) => a.name.localeCompare(b.name));
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    active: u.active,
    status: u.status,
    departments,
  };
};

const emailTaken = () =>
  new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');

const loadUser = async (db: Queryable, id: string) => {
  const u = await db.appUser.findFirst({ where: { id, deletedAt: null }, select: userSelect });
  if (!u) throw notFound('User not found');
  return toAdminUser(u);
};

/** Ends every login of this user: their refresh tokens stop working, and access tokens expire in minutes. */
const signOutEverywhere = (db: Queryable, userId: string) =>
  db.refreshToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });

export interface UserListQuery {
  deleted?: boolean | undefined;
  q?: string | undefined;
  role?: Role | undefined;
  active?: boolean | undefined;
  status?: UserStatus | undefined;
  /** Only people granted this department. */
  departmentId?: string | undefined;
  limit: number;
  cursor?: [string, string] | undefined;
}

/** In a LIKE pattern % and _ are wildcards; a search for them should find them, not everything. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Users by name, paged by a (name, id) cursor, optionally filtered by a name or email fragment, role, status or department. */
export async function listUsers(db: Db, f: UserListQuery = { limit: 50 }) {
  const rows = await db.appUser.findMany({
    where: {
      deletedAt: f.deleted ? { not: null } : null,
      ...(f.role && { role: f.role }),
      ...(f.active !== undefined && { active: f.active }),
      ...(f.status && { status: f.status }),
      ...(f.departmentId && { grants: { some: { departmentId: f.departmentId } } }),
      ...(f.q && {
        OR: [
          { name: { contains: escapeLike(f.q), mode: 'insensitive' as const } },
          { email: { contains: escapeLike(f.q), mode: 'insensitive' as const } },
        ],
      }),
      ...(f.cursor && {
        AND: [
          {
            OR: [{ name: { gt: f.cursor[0] } }, { name: f.cursor[0], id: { gt: f.cursor[1] } }],
          },
        ],
      }),
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: f.limit + 1,
    select: userSelect,
  });
  const page = rows.slice(0, f.limit);
  const last = page.at(-1);
  return {
    items: page.map(toAdminUser),
    nextCursor: rows.length > f.limit && last ? encodeCursor([last.name, last.id]) : null,
  };
}

export interface NewUser {
  email: string;
  name: string;
  password: string;
  role: Role;
  departmentIds: string[];
}

export async function createUser(db: Db, log: Logger, actor: AuthUser, input: NewUser) {
  const departmentIds = [...new Set(input.departmentIds)];
  const passwordHash = await hashPassword(input.password); // before the transaction: it is slow by design
  try {
    return await db.$transaction(async (tx) => {
      if (
        (await tx.department.count({ where: { id: { in: departmentIds }, deletedAt: null } })) !==
        departmentIds.length
      ) {
        throw badRequest('Unknown department');
      }
      const created = await tx.appUser.create({
        data: {
          email: input.email,
          name: input.name,
          role: input.role,
          passwordHash,
          // An admin vouches for the person: no email step, no approval step.
          emailVerifiedAt: new Date(),
          grants: { create: departmentIds.map((departmentId) => ({ departmentId })) },
        },
        select: { id: true },
      });
      await recordAudit(tx, log, {
        type: 'USER_CREATED',
        actorId: actor.id,
        // Audit keys keep the old spelling (T-32 decision 4): the log is append-only. No email: the trail can never forget it,
        // and the user row (where it can be anonymised) is found by `userId` (docs/data-classification.md).
        payload: { userId: created.id, role: input.role, clientIds: departmentIds },
      });
      return loadUser(tx, created.id);
    });
  } catch (e) {
    if (isUnique(e)) throw emailTaken();
    throw e;
  }
}

export interface UserPatch {
  name?: string | undefined;
  email?: string | undefined;
  role?: Role | undefined;
  active?: boolean | undefined;
  password?: string | undefined;
}

/**
 * There must always be an active admin. Two admins demoting each other at the same moment would
 * otherwise both pass their own check, so the active admins are locked (in id order, no deadlock)
 * and the survivors counted inside the transaction.
 */
async function assertAnotherAdminRemains(tx: Queryable, leavingId: string) {
  const admins = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM app_user
    WHERE role = 'ADMIN' AND active AND deleted_at IS NULL
    ORDER BY id FOR UPDATE`;
  if (!admins.some((a) => a.id !== leavingId)) {
    throw new AppError(409, 'LAST_ADMIN', 'There must be at least one active admin');
  }
}

export async function updateUser(
  db: Db,
  log: Logger,
  actor: AuthUser,
  id: string,
  patch: UserPatch,
) {
  // Self-demotion or self-lockout could leave the system with no admin, so nobody does it to themselves.
  if (id === actor.id && patch.role !== undefined)
    throw forbidden('You cannot change your own role');
  if (id === actor.id && patch.active === false) throw forbidden('You cannot deactivate yourself');
  const passwordHash =
    patch.password === undefined ? undefined : await hashPassword(patch.password);

  try {
    return await db.$transaction(async (tx) => {
      const current = await tx.appUser.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound('User not found');
      const stopsBeingAdmin =
        current.role === 'ADMIN' &&
        current.active &&
        ((patch.role !== undefined && patch.role !== 'ADMIN') || patch.active === false);
      if (stopsBeingAdmin) await assertAnotherAdminRemains(tx, id);

      const data: Prisma.AppUserUpdateInput = {};
      const changed: Record<string, InputJsonValue> = {};
      const set = <K extends 'name' | 'email'>(k: K, v: UserPatch[K]) => {
        if (v !== undefined && v !== current[k]) {
          data[k] = v;
          // A name or an email is personal data and the trail never forgets: record that it changed, not what it was.
          changed[k] = 'changed';
        }
      };
      set('name', patch.name);
      set('email', patch.email);
      // Disable and enable are status changes (T-54): ACTIVE <-> DISABLED, with their own audit events. `active` follows by itself.
      let statusEvent: 'USER_DISABLED' | 'USER_ENABLED' | undefined;
      if (patch.active !== undefined && patch.active !== current.active) {
        changed.active = { from: current.active, to: patch.active }; // the edit trail keeps saying what the edit changed
        if (patch.active) {
          // Switching a pending or rejected registration "on" would skip the decision; those go through approve.
          if (current.status !== 'DISABLED') {
            throw new AppError(
              409,
              'NOT_DISABLED',
              'Only a disabled account can be enabled; use approve for a registration',
            );
          }
          data.status = 'ACTIVE';
          statusEvent = 'USER_ENABLED';
        } else {
          data.status = 'DISABLED';
          statusEvent = 'USER_DISABLED';
        }
      }
      const roleChanged = patch.role !== undefined && patch.role !== current.role;
      if (roleChanged) data.role = patch.role!;
      if (passwordHash) data.passwordHash = passwordHash;

      if (Object.keys(data).length > 0) await tx.appUser.update({ where: { id }, data });
      if (roleChanged) {
        await recordAudit(tx, log, {
          type: 'USER_ROLE_CHANGED',
          actorId: actor.id,
          payload: { userId: id, from: current.role, to: patch.role! },
        });
      }
      if (statusEvent) {
        await recordAudit(tx, log, {
          type: statusEvent,
          actorId: actor.id,
          payload: { userId: id, from: current.status },
        });
      }
      if (Object.keys(changed).length > 0 || passwordHash) {
        await recordAudit(tx, log, {
          type: 'USER_UPDATED',
          actorId: actor.id,
          // The password itself is never recorded, only the fact that it was reset.
          payload: { userId: id, changes: changed, passwordReset: Boolean(passwordHash) },
        });
      }
      if (passwordHash || patch.active === false) {
        await signOutEverywhere(tx, id);
        await revokeKeysOf(tx, log, actor.id, id, 'sessions ended (deactivated or password reset)');
      }
      return loadUser(tx, id);
    });
  } catch (e) {
    if (isUnique(e)) throw emailTaken();
    throw e;
  }
}

/** How long a deleted account can be restored. After this its personal data is anonymised (docs/data-classification.md). */
export const USER_RESTORE_WINDOW_DAYS = 30;
const restoreCutoff = (now = Date.now()) =>
  new Date(now - USER_RESTORE_WINDOW_DAYS * 24 * 3600 * 1000);

/**
 * Anonymises, in place, every user deleted more than USER_RESTORE_WINDOW_DAYS ago: the email and name stop being personal data and
 * the password can no longer be verified. The row stays, because questions and audit events point at it (`ON DELETE RESTRICT`), and
 * the audit viewer reads the actor's name from this row, so the trail follows. Returns how many accounts it changed.
 *
 * Safe to run twice and from two processes (T-45 is about that timer running once per replica): a row already anonymised is not
 * selected again, and `SKIP LOCKED` makes a second run leave alone the rows the first one holds instead of waiting or deadlocking.
 */
export async function anonymiseDeletedUsers(db: Db, now = Date.now()): Promise<number> {
  return db.$executeRaw`
    WITH victims AS (
      SELECT id FROM app_user
       WHERE deleted_at < ${restoreCutoff(now)} AND email NOT LIKE '%@anonymised.invalid'
       ORDER BY id FOR UPDATE SKIP LOCKED)
    UPDATE app_user u
       SET email = 'deleted-' || u.id::text || '@anonymised.invalid', name = 'Deleted user', password_hash = '!anonymised'
      FROM victims v WHERE u.id = v.id`;
}

/**
 * Undoes deleteUser. The account comes back switched off: the sessions it had were already signed out,
 * and letting someone in again is a decision an admin makes explicitly (edit, set active).
 */
export async function restoreUser(db: Db, log: Logger, actor: AuthUser, id: string) {
  return db.$transaction(async (tx) => {
    // Row lock first: two restores of one user are one restore and one 404, not two audit rows (T-33).
    const deleted = await tx.$queryRaw<{ id: string; deleted_at: Date }[]>`
      SELECT id, deleted_at FROM app_user WHERE id = ${id}::uuid AND deleted_at IS NOT NULL FOR UPDATE`;
    if (deleted.length === 0) throw notFound('Deleted user not found');
    // Decided by time, not by "has the job run yet", so this does not wait for the six-hourly timer (the same idea as T-42's expired keys).
    if (deleted[0]!.deleted_at < restoreCutoff()) {
      throw new AppError(
        409,
        'RESTORE_WINDOW_PASSED',
        `This account was deleted more than ${USER_RESTORE_WINDOW_DAYS} days ago and has been anonymised`,
      );
    }
    const current = await tx.appUser.findFirst({ where: { id, deletedAt: { not: null } } });
    if (!current) throw notFound('Deleted user not found');
    await tx.appUser.update({ where: { id }, data: { deletedAt: null, active: false } });
    await recordAudit(tx, log, {
      type: 'USER_RESTORED',
      actorId: actor.id,
      payload: { userId: id, role: current.role },
    });
    return loadUser(tx, id);
  });
}

/** Soft delete: the account can no longer sign in or be listed, but the questions and history it made stay. */
export async function deleteUser(db: Db, log: Logger, actor: AuthUser, id: string) {
  if (id === actor.id) throw forbidden('You cannot delete yourself');
  await db.$transaction(async (tx) => {
    const current = await tx.appUser.findFirst({ where: { id, deletedAt: null } });
    if (!current) throw notFound('User not found');
    if (current.role === 'ADMIN' && current.active) await assertAnotherAdminRemains(tx, id);
    await tx.appUser.update({ where: { id }, data: { deletedAt: new Date(), active: false } });
    await signOutEverywhere(tx, id);
    await revokeKeysOf(tx, log, actor.id, id, 'user deleted');
    await recordAudit(tx, log, {
      type: 'USER_DELETED',
      actorId: actor.id,
      payload: { userId: id, role: current.role },
    });
  });
}

/** Replaces the user's department (formerly `client`) grants with exactly `departmentIds`. */
export async function setUserDepartments(
  db: Db,
  log: Logger,
  actor: AuthUser,
  id: string,
  departmentIds: string[],
) {
  const wanted = [...new Set(departmentIds)];
  return db.$transaction(async (tx) => {
    // Lock the user row first. Without it this runs alongside deleteUser (the foreign-key check on a new grant does not
    // wait for a delete), and grants could be saved for a user who was deleted a moment earlier (T-33).
    const live = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM app_user WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (live.length === 0) throw notFound('User not found');
    const user = await tx.appUser.findFirst({
      where: { id, deletedAt: null },
      select: {
        grants: { where: { department: { deletedAt: null } }, select: { departmentId: true } },
      },
    });
    if (!user) throw notFound('User not found');
    if (
      (await tx.department.count({ where: { id: { in: wanted }, deletedAt: null } })) !==
      wanted.length
    ) {
      throw badRequest('Unknown department');
    }

    const had = new Set(user.grants.map((g) => g.departmentId));
    const added = wanted.filter((c) => !had.has(c));
    const removed = [...had].filter((c) => !wanted.includes(c));
    if (added.length + removed.length > 0) {
      await tx.departmentGrant.deleteMany({ where: { userId: id, departmentId: { in: removed } } });
      await tx.departmentGrant.createMany({
        data: added.map((departmentId) => ({ userId: id, departmentId })),
        skipDuplicates: true, // a stale grant to a since-deleted department may already exist
      });
      await recordAudit(tx, log, {
        type: 'USER_CLIENTS_CHANGED',
        actorId: actor.id,
        payload: { userId: id, added, removed },
      });
    }
    return loadUser(tx, id);
  });
}

export type Decision = 'APPROVED' | 'REJECTED';

/**
 * An admin decides a registration (T-54). Approve: PENDING_APPROVAL (or a REJECTED one, changed their mind) to ACTIVE. Reject:
 * PENDING_APPROVAL to REJECTED, which stays until an admin approves it: the email is not free to register again. The row is locked first,
 * so two admins deciding at once are one decision and one 409, with one audit row.
 */
export async function decideRegistration(
  db: Db,
  log: Logger,
  actor: AuthUser,
  id: string,
  decision: Decision,
) {
  return db.$transaction(async (tx) => {
    const live = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM app_user WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (live.length === 0) throw notFound('User not found');
    const current = await tx.appUser.findFirst({ where: { id, deletedAt: null } });
    if (!current) throw notFound('User not found');
    const allowed: UserStatus[] =
      decision === 'APPROVED' ? ['PENDING_APPROVAL', 'REJECTED'] : ['PENDING_APPROVAL'];
    if (!allowed.includes(current.status)) {
      throw new AppError(409, 'NOT_PENDING', 'This registration is not waiting for a decision');
    }
    await tx.appUser.update({
      where: { id },
      data: { status: decision === 'APPROVED' ? 'ACTIVE' : 'REJECTED' },
    });
    await recordAudit(tx, log, {
      type: decision === 'APPROVED' ? 'USER_APPROVED' : 'USER_REJECTED',
      actorId: actor.id,
      payload: { userId: id, from: current.status },
    });
    return loadUser(tx, id);
  });
}
