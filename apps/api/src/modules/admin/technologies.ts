import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { Prisma } from '../../generated/prisma/client.js';
import type { Db, Queryable } from '../../db/prisma.js';
import { AppError, badRequest, notFound } from '../../http/errors.js';
import type { AuthUser } from '../../types/express.js';
import { recordAudit } from '../audit/audit.repo.js';
import { tagUsageCounts } from '../questions/question.repo.js';

/**
 * Technologies belong to departments (many-to-many, `department_tag`). A technology is "exclusive" to a
 * department when no other live department uses it: only those are archived along with it. Archived
 * technologies keep their links, so each department can list and restore its own.
 */
const IN_TECH = { category: { slug: 'technology' } } as const;

const isUnique = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/**
 * The identity of a technology name. Case, spaces, dots, dashes and underscores do not matter, so
 * "Node.js", "node-js" and "nodejs" are one technology. Symbols and letters do: "C", "C++" and "C#"
 * stay three different ones, and non-Latin names keep their own identity.
 */
export const keyOf = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s._-]/gu, '');

/** A name needs at least one letter or digit, in any script. */
export const hasLetterOrDigit = (s: string) => /[\p{L}\p{N}]/u.test(s);

/**
 * The stored `value`: lowercase ASCII, safe in a URL and in the "category:value" tag grammar.
 * Symbols are spelled out (C++ is c-plus-plus, C# is c-sharp), accents dropped (Café is cafe), and a
 * name with no Latin letters at all gets a stable hash so it still has a valid, unique value.
 */
export function slugOf(label: string): string {
  const slug = label
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\+/g, '-plus')
    .replace(/#/g, '-sharp')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (
    slug || `tech-${createHash('sha1').update(label.normalize('NFKC')).digest('hex').slice(0, 8)}`
  );
}

/** The first of value, value-2, value-3 ... not in `taken`: two names may share a base value. */
export const freeValue = (base: string, taken: Set<string>) => {
  let v = base;
  for (let n = 2; taken.has(v); n++) v = `${base}-${n}`;
  return v;
};

/**
 * Serialises name changes inside ONE list (a tag category). "Does this name exist?" followed by "use it" is a
 * check-then-write: two admins doing it at once both pass the check and both write (T-33). Taking this row lock
 * first makes the second one wait, and then see the first one's name. Always taken before any tag row is
 * touched, and it is the only lock these operations take on a category, so it cannot deadlock.
 */
export const lockCategory = (tx: Queryable, categoryId: string) =>
  tx.$queryRaw`SELECT 1 FROM tag_category WHERE id = ${categoryId}::uuid FOR UPDATE`;

const liveDepartment = async (db: Queryable, id: string) => {
  const c = await db.department.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
  if (!c) throw notFound('Department not found');
};

/** Ids of the department's active technologies that no other live department uses. */
export async function exclusiveTechnologyIds(
  db: Queryable,
  departmentId: string,
): Promise<string[]> {
  const tags = await db.tag.findMany({
    where: { ...IN_TECH, archivedAt: null, departments: { some: { departmentId } } },
    select: {
      id: true,
      departments: { select: { departmentId: true, department: { select: { deletedAt: true } } } },
    },
  });
  return tags
    .filter(
      (t) =>
        !t.departments.some(
          (l) => l.departmentId !== departmentId && l.department.deletedAt === null,
        ),
    )
    .map((t) => t.id);
}

export async function listDepartmentTechnologies(db: Db, departmentId: string) {
  await liveDepartment(db, departmentId);
  const [links, available] = await Promise.all([
    db.departmentTag.findMany({
      where: { departmentId, tag: IN_TECH },
      select: {
        tag: {
          select: {
            id: true,
            value: true,
            label: true,
            archivedAt: true,
            departments: {
              select: { departmentId: true, department: { select: { deletedAt: true } } },
            },
          },
        },
      },
    }),
    db.tag.findMany({
      where: { ...IN_TECH, archivedAt: null, departments: { none: { departmentId } } },
      orderBy: { label: 'asc' },
      select: { id: true, label: true },
    }),
  ]);
  // Only this department's technologies are counted, not every tag on every question.
  const usage = await tagUsageCounts(
    db,
    links.map((l) => l.tag.id),
  );
  const rows = links
    .map(({ tag: t }) => ({
      id: t.id,
      value: t.value,
      label: t.label,
      archived: t.archivedAt !== null,
      questionCount: usage.get(t.id) ?? 0,
      shared: t.departments.some(
        (l) => l.departmentId !== departmentId && l.department.deletedAt === null,
      ),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return {
    active: rows.filter((r) => !r.archived),
    archived: rows.filter((r) => r.archived),
    available,
  };
}

/** Adds a technology to a department: links the existing one when the name matches, else creates it. */
export async function addDepartmentTechnology(
  db: Db,
  log: Logger,
  actor: AuthUser,
  departmentId: string,
  rawLabel: string,
) {
  const label = rawLabel.trim();
  const key = keyOf(label);
  if (!hasLetterOrDigit(label)) throw badRequest('Use letters or numbers in the name');

  const run = () =>
    db.$transaction(async (tx) => {
      await liveDepartment(tx, departmentId);
      const category = await tx.tagCategory.findUniqueOrThrow({ where: { slug: 'technology' } });
      await lockCategory(tx, category.id);
      const all = await tx.tag.findMany({
        where: IN_TECH,
        select: { id: true, value: true, label: true, archivedAt: true },
      });
      const existing = all.find((t) => keyOf(t.label) === key || keyOf(t.value) === key);
      let tag = existing;
      if (!tag) {
        tag = await tx.tag.create({
          data: {
            categoryId: category.id,
            value: freeValue(slugOf(label), new Set(all.map((t) => t.value))),
            label,
          },
          select: { id: true, value: true, label: true, archivedAt: true },
        });
        await recordAudit(tx, log, {
          type: 'TAG_CREATED',
          actorId: actor.id,
          payload: { tagId: tag.id, label },
        });
      } else if (tag.archivedAt) {
        await tx.tag.update({
          where: { id: tag.id },
          data: { archivedAt: null, archivedByDepartmentId: null },
        });
        await recordAudit(tx, log, {
          type: 'TAG_RESTORED',
          actorId: actor.id,
          payload: { tagId: tag.id, label: tag.label },
        });
      }
      const link = await tx.departmentTag.createMany({
        data: [{ departmentId, tagId: tag.id }],
        skipDuplicates: true,
      });
      if (link.count > 0) {
        await recordAudit(tx, log, {
          type: 'TAG_LINKED',
          actorId: actor.id,
          payload: { tagId: tag.id, label: tag.label, clientId: departmentId },
        });
      }
      return { id: tag.id, label: tag.label, created: !existing };
    });
  try {
    return await run();
  } catch (e) {
    // Two admins adding the same new name at once: the unique index decides, the loser just links.
    if (isUnique(e)) return run();
    throw e;
  }
}

/** Shared technology: unlink from this department only. Exclusive: archive it (the link stays). */
export async function removeDepartmentTechnology(
  db: Db,
  log: Logger,
  actor: AuthUser,
  departmentId: string,
  tagId: string,
) {
  await db.$transaction(async (tx) => {
    await liveDepartment(tx, departmentId);
    const link = await tx.departmentTag.findFirst({
      where: { departmentId, tagId, tag: { ...IN_TECH, archivedAt: null } },
      select: { tag: { select: { label: true } } },
    });
    if (!link) throw notFound('Technology not found in this department');
    const exclusive = (await exclusiveTechnologyIds(tx, departmentId)).includes(tagId);
    // Audit payloads keep the key `clientId`: audit_event is append-only, so old rows already use it.
    const payload = { tagId, label: link.tag.label, clientId: departmentId };
    if (exclusive) {
      await tx.tag.update({ where: { id: tagId }, data: { archivedAt: new Date() } });
      await recordAudit(tx, log, { type: 'TAG_ARCHIVED', actorId: actor.id, payload });
    } else {
      await tx.departmentTag.delete({ where: { departmentId_tagId: { departmentId, tagId } } });
      await recordAudit(tx, log, { type: 'TAG_UNLINKED', actorId: actor.id, payload });
    }
  });
}

export async function restoreDepartmentTechnology(
  db: Db,
  log: Logger,
  actor: AuthUser,
  departmentId: string,
  tagId: string,
) {
  await db.$transaction(async (tx) => {
    await liveDepartment(tx, departmentId);
    const link = await tx.departmentTag.findFirst({
      where: { departmentId, tagId, tag: { ...IN_TECH, archivedAt: { not: null } } },
      select: { tag: { select: { label: true } } },
    });
    if (!link) throw notFound('Archived technology not found in this department');
    await tx.tag.update({
      where: { id: tagId },
      data: { archivedAt: null, archivedByDepartmentId: null },
    });
    await recordAudit(tx, log, {
      type: 'TAG_RESTORED',
      actorId: actor.id,
      payload: { tagId, label: link.tag.label, clientId: departmentId },
    });
  });
}

/** Label only: the value (slug) appears in URLs and saved filters, so it never changes. */
export async function renameTechnology(
  db: Db,
  log: Logger,
  actor: AuthUser,
  tagId: string,
  rawLabel: string,
) {
  const label = rawLabel.trim();
  const key = keyOf(label);
  if (!hasLetterOrDigit(label)) throw badRequest('Use letters or numbers in the name');
  return db.$transaction(async (tx) => {
    const category = await tx.tagCategory.findUniqueOrThrow({ where: { slug: 'technology' } });
    await lockCategory(tx, category.id);
    const all = await tx.tag.findMany({ where: IN_TECH, select: { id: true, label: true } });
    const current = all.find((t) => t.id === tagId);
    if (!current) throw notFound('Technology not found');
    if (all.some((t) => t.id !== tagId && keyOf(t.label) === key)) {
      throw new AppError(409, 'TECHNOLOGY_EXISTS', 'A technology with this name already exists');
    }
    if (label !== current.label) {
      await tx.tag.update({ where: { id: tagId }, data: { label } });
      await recordAudit(tx, log, {
        type: 'TAG_UPDATED',
        actorId: actor.id,
        payload: { tagId, from: current.label, to: label },
      });
    }
    return { id: tagId, label };
  });
}

const NO_LIVE_DEPARTMENT = { departments: { none: { department: { deletedAt: null } } } } as const;

/** The "Other" group: technologies no live department uses, active and archived. */
export async function listOtherTechnologies(db: Db) {
  const [tags, usage] = await Promise.all([
    db.tag.findMany({
      where: { ...IN_TECH, ...NO_LIVE_DEPARTMENT },
      orderBy: { label: 'asc' },
      select: { id: true, value: true, label: true, archivedAt: true },
    }),
    tagUsageCounts(db),
  ]);
  const rows = tags.map((t) => ({
    id: t.id,
    value: t.value,
    label: t.label,
    archived: t.archivedAt !== null,
    questionCount: usage.get(t.id) ?? 0,
    shared: false,
  }));
  return { active: rows.filter((r) => !r.archived), archived: rows.filter((r) => r.archived) };
}

/**
 * Archive or restore an "Other" technology. One that a live department uses is managed from that
 * department (Remove / Restore there), so it is refused here.
 */
export async function setOtherTechnologyArchived(
  db: Db,
  log: Logger,
  actor: AuthUser,
  tagId: string,
  archived: boolean,
) {
  await db.$transaction(async (tx) => {
    const current = await tx.tag.findFirst({
      where: { id: tagId, ...IN_TECH },
      select: {
        label: true,
        archivedAt: true,
        departments: { select: { department: { select: { deletedAt: true } } } },
      },
    });
    if (!current) throw notFound('Technology not found');
    if (current.departments.some((l) => l.department.deletedAt === null)) {
      throw new AppError(
        409,
        'TECHNOLOGY_IN_DEPARTMENT',
        'This technology belongs to a department. Manage it from there.',
      );
    }
    if ((current.archivedAt !== null) === archived) throw notFound('Technology not found');
    await tx.tag.update({
      where: { id: tagId },
      data: { archivedAt: archived ? new Date() : null, archivedByDepartmentId: null },
    });
    await recordAudit(tx, log, {
      type: archived ? 'TAG_ARCHIVED' : 'TAG_RESTORED',
      actorId: actor.id,
      payload: { tagId, label: current.label },
    });
  });
}
