import { createHash } from 'node:crypto';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import type { Logger } from 'pino';
import type { Db } from './db/prisma.js';

/**
 * Notifications on a queue (T-45). Only used when REDIS_URL is set: without Redis the notification is inserted inside the review's
 * transaction, as before (modules/questions/service.ts). Two sides:
 *  - the API ADDS a job after the review has committed (`createNotifier`);
 *  - the worker process TAKES jobs and inserts the row (`startNotificationWorker`).
 * Delivery is at-least-once, so the insert is idempotent. A job that fails its last attempt is copied to a second queue, the dead-letter
 * queue, which nothing consumes: a person looks at it. BullMQ has no "DLQ" switch; this is the convention.
 */

export const NOTIFY_QUEUE = 'notifications';
export const DEAD_QUEUE = 'notifications-dead';
export const ATTEMPTS = 5;
/** First retry after this long, then double (exponential): 1 s, 2 s, 4 s, 8 s. */
export const BACKOFF_MS = 1000;
/** How long the producer refuses to try Redis after it failed. Without it every request during an outage would wait out the timeout. */
const COOLDOWN_MS = 5000;
const ADD_TIMEOUT_MS = 1000;

export interface NotifyJob {
  userId: string;
  type: 'QUESTION_APPROVED' | 'QUESTION_REJECTED';
  questionId: string;
}

/**
 * An email to send (T-54), on the same queue and worker as the notifications: it needs the same retries and the same dead-letter copy.
 * The job names the person and the kind of mail and nothing else: no address, no token, no link, so neither Redis nor the dead-letter
 * copy (which is never removed) holds anything to misuse. The worker looks the user up and, for `verify`, mints the token when it sends.
 */
export interface MailJob {
  kind: 'mail';
  mail: 'verify' | 'admin-new-user' | 'approved' | 'rejected';
  userId: string;
  /** Typed by an admin on `rejected`; short free text, shown in that one email. */
  reason?: string | undefined;
}
export type QueueJob = NotifyJob | MailJob;
export const isMailJob = (j: QueueJob): j is MailJob => 'kind' in j && j.kind === 'mail';

export interface QueueOptions {
  /** Redis key prefix. Tests use their own so they never see each other's jobs. */
  prefix?: string;
  attempts?: number;
  backoffMs?: number;
}

/** Connection settings from REDIS_URL. NOT the rate limiter's client: that one has a 250 ms command timeout and would cut a worker's blocking read. */
export function connectionFromUrl(url: string, extra: Record<string, unknown> = {}) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
    ...(u.protocol === 'rediss:' && { tls: {} }),
    ...extra,
  } as ConnectionOptions;
}

/** A UUID derived from a job id (version 5 layout), so that delivering the same job twice is the same primary key twice. */
export function idFromJobId(jobId: string): string {
  const b = createHash('sha1').update(`qb-notification:${jobId}`).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Inserts the notification, once: a repeat of the same job hits the primary key and counts as done. */
export async function deliverNotification(db: Db, jobId: string, data: NotifyJob) {
  try {
    await db.notification.create({ data: { id: idFromJobId(jobId), ...data } });
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') return; // already delivered by an earlier attempt
    throw err;
  }
}

export interface Notifier {
  /** Adds the job; rejects if Redis cannot be reached quickly (the caller then inserts directly). `decisionKey` makes the job id. */
  enqueue(data: QueueJob, decisionKey: string): Promise<void>;
  counts(): Promise<{ waiting: number; dead: number }>;
  close(): Promise<void>;
}

export function createNotifier(url: string, opts: QueueOptions = {}): Notifier {
  const { prefix, attempts = ATTEMPTS, backoffMs = BACKOFF_MS } = opts;
  // Fail fast: no offline queue (a command while disconnected is refused at once), and a command timeout for a connection that is
  // up but silent. BullMQ's own default is to wait for ever, which would hang a review until Redis came back.
  const connection = connectionFromUrl(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 1000,
    commandTimeout: ADD_TIMEOUT_MS,
  });
  const queue = new Queue<QueueJob>(NOTIFY_QUEUE, { connection, ...(prefix && { prefix }) });
  const dead = new Queue(DEAD_QUEUE, { connection, ...(prefix && { prefix }) });
  // An error event nobody listens to is an unhandled exception. The failure shows up where it matters: in `enqueue` rejecting.
  queue.on('error', () => {});
  dead.on('error', () => {});
  let downUntil = 0;

  // Queue.add waits for the connection to be ready, with no limit of its own, so the limit is here.
  const within = <T>(p: Promise<T>) =>
    Promise.race([
      p,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('queue timeout')), ADD_TIMEOUT_MS).unref(),
      ),
    ]);

  return {
    async enqueue(data, decisionKey) {
      if (Date.now() < downUntil) throw new Error('queue unavailable (cooling down)');
      try {
        await within(
          queue.add('notify', data, {
            // BullMQ forbids ':' in an id. The same decision added twice is one job.
            jobId: decisionKey,
            attempts,
            backoff: { type: 'exponential', delay: backoffMs },
            removeOnComplete: { age: 3600 },
            removeOnFail: { age: 14 * 24 * 3600 },
          }),
        );
      } catch (err) {
        downUntil = Date.now() + COOLDOWN_MS;
        throw err;
      }
    },
    async counts() {
      const [w, d] = await within(
        Promise.all([queue.getJobCounts('waiting', 'delayed'), dead.getJobCounts('waiting')]),
      );
      return { waiting: (w.waiting ?? 0) + (w.delayed ?? 0), dead: d.waiting ?? 0 };
    },
    async close() {
      await Promise.allSettled([queue.close(), dead.close()]);
    },
  };
}

type Deliver = (jobId: string, data: NotifyJob) => Promise<void>;
type DeliverMail = (job: MailJob) => Promise<void>;

/** The consumer, for the worker process. `deliver` is the seam the tests use to make delivery fail. */
export function startNotificationWorker(
  url: string,
  db: Db,
  logger: Logger,
  opts: QueueOptions & { deliver?: Deliver; deliverMail?: DeliverMail } = {},
) {
  const { prefix, deliver = (id, d) => deliverNotification(db, id, d), deliverMail } = opts;
  // A worker blocks on a read, so unlike the producer it must wait for ever and must not time out its commands.
  const connection = connectionFromUrl(url, { maxRetriesPerRequest: null });
  const deadQueue = new Queue(DEAD_QUEUE, { connection, ...(prefix && { prefix }) });
  deadQueue.on('error', () => {});
  const worker = new Worker<QueueJob>(
    NOTIFY_QUEUE,
    async (job) => {
      if (!isMailJob(job.data)) return deliver(job.id!, job.data);
      // A worker without SMTP settings fails the job (retried, then dead-lettered) instead of dropping the mail without a trace.
      if (!deliverMail) throw new Error('this worker has no mail settings (SMTP_HOST)');
      return deliverMail(job.data);
    },
    {
      connection,
      concurrency: 5,
      ...(prefix && { prefix }),
    },
  );
  worker.on('error', (err) => logger.error({ err }, 'notification worker: redis error'));
  worker.on('failed', (job, err) => {
    if (!job) return;
    const last = job.attemptsMade >= (job.opts.attempts ?? 1);
    logger.warn(
      { jobId: job.id, attempt: job.attemptsMade, last, err: err.message },
      'notification job failed',
    );
    if (!last) return;
    // Final failure: keep a copy where a person will look. The copy carries the error, never anything beyond the job's own ids.
    deadQueue
      .add(
        'dead',
        {
          ...job.data,
          failedJobId: job.id,
          attempts: job.attemptsMade,
          error: err.message.slice(0, 500),
        },
        { jobId: `dead-${job.id}`, removeOnComplete: false, removeOnFail: false },
      )
      .then(() =>
        logger.error({ jobId: job.id }, 'notification job moved to the dead-letter queue'),
      )
      .catch((e) =>
        logger.error(
          { err: e, jobId: job.id },
          'could not copy a failed job to the dead-letter queue',
        ),
      );
  });
  return {
    /** Waits for jobs in progress, then disconnects. */
    async close() {
      await worker.close();
      await deadQueue.close();
    },
  };
}
