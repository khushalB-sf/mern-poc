import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { Db } from '../db/prisma.js';
import type { Prisma } from '../generated/prisma/client.js';
import { AppError, badRequest } from './errors.js';

/**
 * Idempotency keys (T-42, docs/201/T-42-idempotency-keys.md). The client sends one `Idempotency-Key` per intended action, on every
 * attempt of it. The key is claimed INSIDE the transaction that does the work, so the claim and the result commit together or not at
 * all, and a second request with the same key waits on the unique index until the first has finished.
 */
const TTL_MS = 24 * 3600 * 1000;
// A UUID fits; the limits only keep the table's key column sane.
const KEY_FORMAT = /^[A-Za-z0-9_-]{8,128}$/;

/** What a finished action leaves on its key: the id of what it made or decided, not a copy of the answer (QA F1: a copy is stale and bypasses access checks). */
export interface Done {
  id: string;
}

export interface Idem {
  userId: string;
  key: string;
  requestHash: string;
}

/**
 * The key and the fingerprint of this request, or undefined when the client sent no key (behaviour is then exactly as before).
 * Call it after the auth and role gates and after body validation: the hash covers the validated body (zod fixes the key order and
 * fills the defaults, so `answerNotes` left out and `""` are one request), and `scope` names the route including any `:id`.
 */
export function idemFrom(req: Request, scope: string): Idem | undefined {
  const key = req.get('Idempotency-Key');
  if (key === undefined) return undefined;
  if (!KEY_FORMAT.test(key)) {
    throw badRequest('Idempotency-Key must be 8 to 128 characters: letters, digits, _ or -');
  }
  const requestHash = createHash('sha256')
    .update(`${scope}\n${JSON.stringify(req.body)}`)
    .digest('hex');
  return { userId: req.user!.id, key, requestHash };
}

/**
 * Claims the key for this transaction. Returns what the action left behind if it was already done (a replay: the caller re-reads it
 * and answers as a GET would), or null when the claim is ours and the caller must do the work and call `storeResult`. Run it first
 * in the transaction.
 *
 * A concurrent claim of the same key blocks here until the other transaction commits (then this one replays) or rolls back (then
 * this one claims). That needs Postgres's default READ COMMITTED: the SELECT after the conflict must see the other commit.
 * A row past its expiry is taken over as if absent, so correctness never depends on the purge.
 */
export async function claimKey(tx: Prisma.TransactionClient, idem: Idem): Promise<Done | null> {
  const expiresAt = new Date(Date.now() + TTL_MS);
  const claimed = await tx.$queryRaw<unknown[]>`
    INSERT INTO idempotency_key (user_id, key, request_hash, expires_at)
    VALUES (${idem.userId}::uuid, ${idem.key}, ${idem.requestHash}, ${expiresAt})
    ON CONFLICT (user_id, key) DO UPDATE
      SET request_hash = EXCLUDED.request_hash, response = NULL, created_at = now(), expires_at = EXCLUDED.expires_at
      WHERE idempotency_key.expires_at < now()
    RETURNING 1`;
  if (claimed.length > 0) return null;

  const [row] = await tx.$queryRaw<{ request_hash: string; response: Done | null }[]>`
    SELECT request_hash, response FROM idempotency_key WHERE user_id = ${idem.userId}::uuid AND key = ${idem.key}`;
  if (!row || row.response === null)
    throw new Error('idempotency key claimed but has no stored response');
  if (row.request_hash !== idem.requestHash) {
    throw new AppError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different request. Use a new key for a new action.',
    );
  }
  return row.response;
}

/** Records the outcome on the claim made by `claimKey`. Same transaction as the work: both commit, or neither does. */
export async function storeResult(tx: Prisma.TransactionClient, idem: Idem, done: Done) {
  await tx.$executeRaw`
    UPDATE idempotency_key SET response = ${JSON.stringify(done)}::jsonb
    WHERE user_id = ${idem.userId}::uuid AND key = ${idem.key}`;
}

/** The action was refused without changing anything (the 409 duplicate): give the key back, so the person can try again with it. */
export async function releaseKey(tx: Prisma.TransactionClient, idem: Idem) {
  await tx.$executeRaw`DELETE FROM idempotency_key WHERE user_id = ${idem.userId}::uuid AND key = ${idem.key}`;
}

/** Housekeeping: rows are already ignored once expired, this only stops the table growing. Returns how many rows went. */
export async function purgeExpiredKeys(db: Db, now = Date.now()): Promise<number> {
  const { count } = await db.idempotencyKey.deleteMany({
    where: { expiresAt: { lt: new Date(now) } },
  });
  return count;
}
