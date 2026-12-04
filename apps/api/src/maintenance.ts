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

/** A job (T-45): how often it should succeed and what it does. `run` returns how many rows it changed. */
export interface Job {
  name: string;
  /** The log line when rows changed. */
  what: string;
  everyMs: number;
  run: (db: Db, now?: number) => Promise<number>;
}

export const JOBS: Job[] = [
  {
    name: 'purge-tokens',
    what: 'purged expired tokens',
    everyMs: SIX_HOURS,
    run: purgeExpiredTokens,
  },
  {
    name: 'purge-idempotency-keys',
    what: 'purged expired idempotency keys',
    everyMs: SIX_HOURS,
    run: purgeExpiredKeys,
  },
  {
    name: 'anonymise-deleted-users',
    what: 'anonymised deleted users',
    everyMs: SIX_HOURS,
    run: anonymiseDeletedUsers,
  },
];

/** After a failure a job waits this long (or its interval, if that is shorter) before trying again: a broken job must not hit the database every tick. */
export const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;

type State = { lastSuccessAt: Date | null; lastFailureAt: Date | null } | null;

/** Due when it has never succeeded or its last success is a whole interval old, unless it failed more recently than it succeeded and the retry delay has not passed. */
function isDue(job: Job, row: State, now: number): boolean {
  const ok = row?.lastSuccessAt?.getTime();
  const failed = row?.lastFailureAt?.getTime();
  if (failed !== undefined && (ok === undefined || failed > ok)) {
    if (now - failed < Math.min(job.everyMs, RETRY_AFTER_FAILURE_MS)) return false;
  }
  return ok === undefined || now - ok >= job.everyMs;
}

/**
 * One attempt at a job (T-45): run it if it is due and nobody else is running it, and leave a row saying what happened. The row is
 * what makes this "once per tick" across instances: the lock alone only stops two runs at the same moment, so the instance that arrives
 * just after another one finished must see that success and stand down. It is read twice, once without the lock (cheap, the common
 * answer is "not due") and once with it (the first instance may have finished while this one waited).
 *
 * A job that throws does not throw out of here: the failure is written to the row and the result is 'failed'. `last_success_at` is
 * not touched, so the metric goes stale and the alert fires; a failure that only reached a log line is a failure nobody notices.
 */
export async function runJob(
  db: Db,
  logger: Logger,
  job: Job,
  now = Date.now(),
): Promise<'ran' | 'failed' | 'not-due' | 'skipped'> {
  const read = (c: Pick<Db, 'jobRun'>) => c.jobRun.findUnique({ where: { name: job.name } });
  if (!isDue(job, await read(db), now)) return 'not-due';
  let outcome: 'ran' | 'failed' | 'not-due' = 'not-due';
  const locked = await runExclusive(db, job.name, async () => {
    if (!isDue(job, await read(db), now)) return;
    const started = Date.now();
    const base = { lastStartedAt: new Date(now) };
    try {
      const changed = await job.run(db, now);
      const done = {
        ...base,
        lastSuccessAt: new Date(now),
        lastError: null,
        lastDurationMs: Date.now() - started,
        lastChanged: changed,
      };
      await db.jobRun.upsert({
        where: { name: job.name },
        create: { name: job.name, ...done },
        update: done,
      });
      if (changed > 0) logger.info({ changed }, job.what);
      outcome = 'ran';
    } catch (err) {
      logger.error({ err }, `housekeeping failed: ${job.what}`);
      const failed = {
        ...base,
        lastFailureAt: new Date(now),
        lastError: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        lastDurationMs: Date.now() - started,
      };
      await db.jobRun.upsert({
        where: { name: job.name },
        create: { name: job.name, ...failed },
        update: failed,
      });
      outcome = 'failed';
    }
  });
  return locked === 'skipped' ? 'skipped' : outcome;
}

/** How often the loop asks "is anything due?". Cheap (one read per job); it is NOT how often the jobs run: that is `Job.everyMs`. */
export const TICK_MS = 60 * 1000;

/**
 * The loop of the worker (T-45). Every tick it offers each job to `runJob`, which decides from the `job_run` row whether it is due. That
 * one rule is what gives:
 * - catch-up: a worker that was down for 20 hours finds a 20-hour-old success on its first tick and runs the job then, not six hours later;
 * - coalescing: twelve missed ticks are one run. Right for "delete everything older than X"; wrong for "send this week's digest", which
 *   needs one run per missed period, so do not copy this loop for that;
 * - once per tick across replicas (runJob's lock and second look);
 * - no overlap: a run that outlasts a tick is not started again by this process (the in-process set) or by another (the lock).
 *
 * `stop()` ends the loop and waits for runs in progress, so a shutdown does not cut a purge off or close the database under it.
 */
export function startMaintenance(
  db: Db,
  logger: Logger,
  { jobs = JOBS, tickMs = TICK_MS }: { jobs?: Job[]; tickMs?: number } = {},
) {
  const inFlight = new Map<string, Promise<unknown>>();
  const tick = () => {
    for (const job of jobs) {
      if (inFlight.has(job.name)) continue;
      const attempt = runJob(db, logger, job)
        .catch((err) => logger.error({ err }, `housekeeping failed: ${job.what}`))
        .finally(() => inFlight.delete(job.name));
      inFlight.set(job.name, attempt);
    }
  };
  tick();
  const timer = setInterval(tick, tickMs).unref(); // never keeps the process alive on its own
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all(inFlight.values());
    },
  };
}
