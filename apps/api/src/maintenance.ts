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

/** Runs the purges and the anonymiser now and every six hours. The timer never keeps the process alive on shutdown. */
export function startMaintenance(db: Db, logger: Logger) {
  const purges = [
    ['purged expired tokens', purgeExpiredTokens],
    ['purged expired idempotency keys', purgeExpiredKeys],
    ['anonymised deleted users', anonymiseDeletedUsers],
  ] as const;
  const run = () => {
    for (const [what, purge] of purges) {
      purge(db).then(
        (n) => n > 0 && logger.info({ changed: n }, what),
        (err) => logger.error({ err }, `housekeeping failed: ${what}`),
      );
    }
  };
  run();
  return setInterval(run, SIX_HOURS).unref();
}
