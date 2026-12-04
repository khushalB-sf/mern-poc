import type { Logger } from 'pino';
import type { Db } from './db/prisma.js';
import { purgeExpiredKeys } from './http/idempotency.js';
import { anonymiseDeletedUsers } from './modules/admin/users.js';

const DAY = 24 * 3600 * 1000;
const SIX_HOURS = 6 * 3600 * 1000;

/**
 * Housekeeping for a table that only ever grows: refresh tokens (one per refresh, so one per 15 minutes of
 * use). A token that expired a week ago, or was used or revoked a month ago, is of
 * no use to anyone; a session that is still alive is never touched. Returns how many rows went.
 */
export async function purgeExpiredTokens(db: Db, now = Date.now()): Promise<number> {
  const week = new Date(now - 7 * DAY);
  const month = new Date(now - 30 * DAY);
  const tokens = await db.refreshToken.deleteMany({
    where: {
      OR: [{ expiresAt: { lt: week } }, { revokedAt: { lt: month } }, { usedAt: { lt: month } }],
    },
  });
  return tokens.count;
}

/**
 * How long one run may hold its lock (T-45). Prisma's own default for an interactive transaction is 5 s, which a purge of a large table
 * can pass; past this the transaction is rolled back, the lock goes with it and a second instance may start the same job while the first
 * is still running. These jobs take well under a second; a longer job needs a renewed lease (a heartbeat row), which is not built.
 */
const LOCK_MAX_MS = 5 * 60 * 1000;

/**
 * Runs `fn` only if no other instance is running the job called `name` right now (T-45). The lock is a Postgres advisory lock held by a
 * transaction (`xact`): it is released at commit, rollback or a dead connection, never by a forgotten unlock, and a pooled connection
 * cannot unlock it from the wrong session the way a session-level lock can. `fn` itself uses the normal client, so it may open its own
 * transactions; this one only holds the lease. Returns 'skipped' when someone else holds it.
 *
 * This is mutual exclusion and nothing more: it does not stop instance B running the job a second after A finished.
 */
export async function runExclusive(
  db: Db,
  name: string,
  fn: () => Promise<unknown>,
): Promise<'ran' | 'skipped'> {
  return db.$transaction(
    async (tx) => {
      const [{ got }] = await tx.$queryRaw<[{ got: boolean }]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`job:${name}`}, 0)) AS got`;
      if (!got) return 'skipped';
      await fn();
      return 'ran';
    },
    { timeout: LOCK_MAX_MS, maxWait: 5_000 },
  );
}

/** Runs the purges and the anonymiser now and every six hours. The timer never keeps the process alive on shutdown. */
export function startMaintenance(db: Db, logger: Logger) {
  const purges = [
    ['purged expired tokens', purgeExpiredTokens],
    ['purged expired idempotency keys', purgeExpiredKeys],
    ['anonymised deleted users', anonymiseDeletedUsers],
  ] as const;
  const run = () => {
    for (const [what, purge] of purges) {
      runExclusive(db, what, async () => {
        const n = await purge(db);
        if (n > 0) logger.info({ changed: n }, what);
      }).catch((err) => logger.error({ err }, `housekeeping failed: ${what}`));
    }
  };
  run();
  return setInterval(run, SIX_HOURS).unref();
}
