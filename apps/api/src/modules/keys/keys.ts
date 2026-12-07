import { createHash, randomBytes } from 'node:crypto';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Db, Queryable } from '../../db/prisma.js';
import { AppError, notFound } from '../../http/errors.js';
import { KEY_SCOPES, canRevokeKey, enforce, type KeyScope } from '../../policy/index.js';
import type { AuthUser } from '../../types/express.js';
import { recordAudit } from '../audit/audit.repo.js';

/** At most this many live keys per person, so a forgotten script cannot pile up credentials. */
export const MAX_ACTIVE_KEYS = 10;
const TOKEN_PREFIX = 'qbk_';
/** `lastUsedAt` is written at most this often per key: a read-heavy script must not turn every GET into a write. */
const LAST_USED_EVERY_MS = 60_000;

export const createKeySchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  scopes: z
    .array(z.enum(KEY_SCOPES))
    .min(1)
    .max(KEY_SCOPES.length)
    .refine((s) => new Set(s).size === s.length, 'Each scope once'),
  // No key lives forever: a leaked key that never expires is leaked forever.
  expiresInDays: z.number().int().min(1).max(365).default(90),
});
export type CreateKeyInput = z.infer<typeof createKeySchema>;

/**
 * The stored form of a token. SHA-256, not Argon2: a password is guessable, so its hash must be slow; a token is
 * 256 random bits, nothing to guess, and a slow hash on every API call would be a way to make the server busy.
 * We look the HASH up (unique index), so the secret itself is never compared and there is no timing to leak.
 */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const view = (k: {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  scopes: k.scopes,
  expiresAt: k.expiresAt,
  revokedAt: k.revokedAt,
  lastUsedAt: k.lastUsedAt,
  createdAt: k.createdAt,
});

/** The token is returned here and nowhere else, ever: only its hash is kept. */
export async function createKey(db: Db, log: Logger, actor: AuthUser, input: CreateKeyInput) {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + input.expiresInDays * 24 * 3600 * 1000);
  const created = await db.$transaction(async (tx) => {
    // The cap is a count, and two requests at nine keys would both pass it: serialise per person (T-33).
    await tx.$queryRaw`SELECT id FROM app_user WHERE id = ${actor.id}::uuid FOR UPDATE`;
    const live = await tx.apiKey.count({
      where: { userId: actor.id, revokedAt: null, expiresAt: { gt: new Date() } },
    });
    if (live >= MAX_ACTIVE_KEYS) {
      throw new AppError(409, 'TOO_MANY_KEYS', `You already have ${MAX_ACTIVE_KEYS} active keys`);
    }
    const row = await tx.apiKey.create({
      data: {
        userId: actor.id,
        name: input.name,
        prefix: token.slice(0, TOKEN_PREFIX.length + 6),
        keyHash: hashToken(token),
        scopes: input.scopes,
        expiresAt,
      },
    });
    // Same transaction as the key: a key without its audit row (or the reverse) cannot exist.
    await recordAudit(tx, log, {
      type: 'API_KEY_CREATED',
      actorId: actor.id,
      payload: { keyId: row.id, name: row.name, prefix: row.prefix, scopes: row.scopes },
    });
    return row;
  });
  return { key: view(created), token };
}

export async function listKeys(db: Db, actor: AuthUser) {
  const rows = await db.apiKey.findMany({
    where: { userId: actor.id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return rows.map(view);
}

/** Revoking twice is one revocation (and one audit row): the conditional update decides, not a read-then-write. */
export async function revokeKey(db: Db, log: Logger, actor: AuthUser, id: string) {
  await db.$transaction(async (tx) => {
    const key = await tx.apiKey.findUnique({ where: { id } });
    if (!key) throw notFound('API key not found');
    enforce(canRevokeKey(actor, key));
    await revokeOne(tx, log, actor.id, key, 'revoked');
  });
}

type KeyRow = { id: string; userId: string; name: string; prefix: string; scopes: string[] };
async function revokeOne(tx: Queryable, log: Logger, actorId: string, key: KeyRow, reason: string) {
  const { count } = await tx.apiKey.updateMany({
    where: { id: key.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count === 0) return; // already revoked, by someone a moment ago
  await recordAudit(tx, log, {
    type: 'API_KEY_REVOKED',
    actorId,
    payload: { keyId: key.id, ownerId: key.userId, name: key.name, prefix: key.prefix, reason },
  });
}

/** Called when a person's sessions are ended (deactivated, deleted, password reset): their keys end with them. */
export async function revokeKeysOf(
  tx: Queryable,
  log: Logger,
  actorId: string,
  userId: string,
  reason: string,
) {
  const keys = await tx.apiKey.findMany({ where: { userId, revokedAt: null } });
  for (const key of keys) await revokeOne(tx, log, actorId, key, reason);
}

/**
 * Turns a token into the person it acts as. Nothing about the owner is stored on the key and nothing is cached:
 * role, grants and `active` are read from the database on every request, so demoting, deactivating or
 * deleting the owner, or revoking the key, takes effect on the very next call.
 */
export async function authenticateKey(db: Db, token: string) {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const key = await db.apiKey.findUnique({
    where: { keyHash: hashToken(token) },
    include: {
      user: {
        select: { id: true, email: true, name: true, role: true, active: true, deletedAt: true },
      },
    },
  });
  const now = new Date();
  if (!key || key.revokedAt || (key.expiresAt && key.expiresAt <= now)) return null;
  if (!key.user.active || key.user.deletedAt) return null;
  if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() > LAST_USED_EVERY_MS) {
    await db.apiKey.updateMany({
      where: { id: key.id, revokedAt: null },
      data: { lastUsedAt: now },
    });
  }
  const { id, email, name, role } = key.user;
  return {
    user: { id, email, name, role } satisfies AuthUser,
    key: { id: key.id, scopes: key.scopes as KeyScope[] },
  };
}
