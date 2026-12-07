/**
 * T-45 (4): notifications on a BullMQ queue, with retries and a dead-letter queue. Needs a real Redis (BullMQ runs Lua scripts that the
 * in-memory fake in fakeRedis.ts cannot):  docker run -d -p 127.0.0.1:6390:6379 redis:7-alpine  and  REDIS_TEST_URL=redis://127.0.0.1:6390
 * CI provides one. Without it these tests are skipped locally, and fail in CI (a skipped test there would be a green lie).
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import pino from 'pino';
import { Queue } from 'bullmq';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/http/app.js';
import {
  DEAD_QUEUE,
  NOTIFY_QUEUE,
  connectionFromUrl,
  createNotifier,
  deliverNotification,
  idFromJobId,
  startNotificationWorker,
  type Notifier,
  type NotifyJob,
} from '../src/queue.js';
import {
  addQuestion,
  buildWorld,
  captureLogger,
  cookieFor,
  makeDb,
  resetDb,
  testConfig,
  type World,
} from './helpers.js';

const REDIS = process.env.REDIS_TEST_URL;
if (!REDIS && process.env.CI)
  throw new Error('REDIS_TEST_URL must be set in CI: the queue tests need a real Redis');
const maybe = REDIS ? describe : describe.skip;

const db = makeDb();
let world: World;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const closers: (() => Promise<unknown>)[] = [];
let prefix: string;

beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  prefix = `qbtest-${randomUUID().slice(0, 8)}`;
});
afterEach(async () => {
  await Promise.allSettled(closers.splice(0).map((c) => c()));
});
afterAll(() => db.$disconnect());

const notifier = (opts = {}): Notifier => {
  const n = createNotifier(REDIS!, { prefix, backoffMs: 20, ...opts });
  closers.push(() => n.close());
  return n;
};
const worker = (opts: { deliver?: (id: string, d: NotifyJob) => Promise<void> } = {}) => {
  const w = startNotificationWorker(REDIS!, db, pino({ level: 'silent' }), { prefix, ...opts });
  closers.push(() => w.close());
  return w;
};
const appWith = (
  n: Notifier | undefined,
  logger = pino({ level: 'silent' }),
  over: Record<string, string> = {},
) => createApp({ config: testConfig(over), logger, db, notifier: n });
const pending = () =>
  addQuestion(db, world, {
    text: 'Please review me',
    authorId: world.users.authorAcme.id,
    departmentId: world.acme.id,
    status: 'PENDING',
  });
const review = (
  app: ReturnType<typeof appWith>,
  id: string,
  body: object = { decision: 'APPROVED' },
) =>
  request(app)
    .post(`/api/questions/${id}/review`)
    .set('Cookie', cookieFor(world.users.reviewer.id))
    .send(body);
const rows = () => db.notification.findMany({ where: { userId: world.users.authorAcme.id } });
/** Raw look at a queue, independent of the code under test. */
const peek = async (name: string) => {
  const q = new Queue(name, { connection: connectionFromUrl(REDIS!), prefix });
  closers.push(() => q.close());
  return q;
};

describe('without Redis nothing changes (this needs no Redis)', () => {
  it('the row is inserted inside the review, so it exists the moment the review answers', async () => {
    const q = await pending();
    expect((await review(appWith(undefined), q.id)).status).toBe(200);
    expect(await rows()).toHaveLength(1);
  });
});

describe('the notification id is derived from the job id', () => {
  it('same job id, same uuid; different job id, different uuid; and it is a well-formed v5 uuid', () => {
    expect(idFromJobId('a-1')).toBe(idFromJobId('a-1'));
    expect(idFromJobId('a-1')).not.toBe(idFromJobId('a-2'));
    expect(idFromJobId('a-1')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
  it('delivering the same job twice (at-least-once delivery) makes one row', async () => {
    const q = await pending();
    const data = {
      userId: world.users.authorAcme.id,
      type: 'QUESTION_APPROVED' as const,
      questionId: q.id,
    };
    await deliverNotification(db, 'job-1', data);
    await deliverNotification(db, 'job-1', data);
    expect(await rows()).toHaveLength(1);
  });
  it('a failure that is not "already delivered" is not swallowed', async () => {
    const data = {
      userId: randomUUID(),
      type: 'QUESTION_APPROVED' as const,
      questionId: randomUUID(),
    }; // no such user
    await expect(deliverNotification(db, 'job-2', data)).rejects.toThrow();
  });
});

maybe('with Redis: the review answers first, the worker writes the row', () => {
  it('end to end: no row at the moment of the answer, exactly one once a worker has run', async () => {
    const n = notifier();
    const q = await pending();
    expect((await review(appWith(n), q.id)).status).toBe(200);
    expect(await rows()).toHaveLength(0); // not in the transaction any more
    worker();
    await vi.waitFor(async () => expect(await rows()).toHaveLength(1), { timeout: 5000 });
    expect((await rows())[0]).toMatchObject({ type: 'QUESTION_APPROVED', questionId: q.id });
    await sleep(300);
    expect(await rows()).toHaveLength(1);
  });

  it('a review that is refused enqueues nothing (409: not pending any more)', async () => {
    const n = notifier();
    const app = appWith(n);
    const q = await pending();
    expect((await review(app, q.id)).status).toBe(200);
    expect((await review(app, q.id)).status).toBe(409);
    expect((await n.counts()).waiting).toBe(1);
  });

  it('a retry of a review that went through (same Idempotency-Key) does not enqueue a second job', async () => {
    const n = notifier();
    const app = appWith(n);
    const q = await pending();
    const key = randomUUID();
    const go = () =>
      request(app)
        .post(`/api/questions/${q.id}/review`)
        .set('Cookie', cookieFor(world.users.reviewer.id))
        .set('Idempotency-Key', key)
        .send({ decision: 'APPROVED' });
    expect((await go()).status).toBe(200);
    const again = await go();
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect((await n.counts()).waiting).toBe(1);
  });

  it('the same decision added twice is one job', async () => {
    const n = notifier();
    const data = {
      userId: world.users.authorAcme.id,
      type: 'QUESTION_APPROVED' as const,
      questionId: randomUUID(),
    };
    await n.enqueue(data, 'same-decision');
    await n.enqueue(data, 'same-decision');
    expect((await n.counts()).waiting).toBe(1);
  });

  it('a delivery that fails once is retried and still makes exactly one notification', async () => {
    const n = notifier();
    let calls = 0;
    worker({
      deliver: async (id, d) => {
        if (++calls === 1) throw new Error('transient');
        await deliverNotification(db, id, d);
      },
    });
    const q = await pending();
    await review(appWith(n), q.id);
    await vi.waitFor(async () => expect(await rows()).toHaveLength(1), { timeout: 8000 });
    expect(calls).toBe(2);
    expect((await n.counts()).dead).toBe(0);
  });

  it('a delivery that always fails ends in the dead-letter queue after the last attempt, with its error', async () => {
    const n = notifier({ attempts: 3 });
    let calls = 0;
    worker({
      deliver: async () => {
        calls++;
        throw new Error('poison');
      },
    });
    const q = await pending();
    await review(appWith(n), q.id);
    await vi.waitFor(async () => expect((await n.counts()).dead).toBe(1), { timeout: 10_000 });
    expect(calls).toBe(3);
    expect(await rows()).toHaveLength(0);
    const dead = (await (await peek(DEAD_QUEUE)).getJobs(['waiting']))[0]!;
    expect(dead.data).toMatchObject({ questionId: q.id, attempts: 3, error: 'poison' });
    expect((await n.counts()).waiting).toBe(0); // nothing left retrying
    // ...and it is a number someone can alert on, from the API's /metrics.
    const TOKEN = 'm'.repeat(20);
    const text = (
      await request(appWith(n, undefined, { METRICS_TOKEN: TOKEN }))
        .get('/api/metrics')
        .set('Authorization', `Bearer ${TOKEN}`)
    ).text;
    expect(text).toMatch(/^notification_dead_letter_jobs 1$/m);
    expect(text).toMatch(/^notification_queue_waiting_jobs 0$/m);
  });

  it('an attempt short of the last does not reach the dead-letter queue', async () => {
    const n = notifier({ attempts: 5, backoffMs: 5000 }); // the retry is far away: the job is "delayed" after attempt 1
    worker({
      deliver: async () => {
        throw new Error('boom');
      },
    });
    const q = await pending();
    await review(appWith(n), q.id);
    await vi.waitFor(async () => expect((await n.counts()).waiting).toBe(1), { timeout: 5000 });
    await sleep(300);
    expect((await n.counts()).dead).toBe(0);
  });

  it('the notification queue is a different queue from the dead-letter queue', async () => {
    expect(NOTIFY_QUEUE).not.toBe(DEAD_QUEUE);
  });
});

describe('Redis unreachable: the review still works and the notification is not lost', () => {
  it('falls back to inserting the row, says so in the log, and does not wait on the dead connection', async () => {
    const dead = createNotifier('redis://127.0.0.1:1', { prefix: 'qbtest-down' }); // nothing listens on port 1
    closers.push(() => dead.close());
    const { logger, lines } = captureLogger();
    const q = await pending();
    const started = Date.now();
    const res = await review(appWith(dead, logger), q.id);
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await rows()).toHaveLength(1);
    expect(lines.join('')).toContain('notification queue unavailable');
    // The next request does not pay the timeout again while the producer is cooling down.
    const q2 = await pending();
    const t2 = Date.now();
    expect((await review(appWith(dead, logger), q2.id)).status).toBe(200);
    expect(Date.now() - t2).toBeLessThan(800);
    expect(await rows()).toHaveLength(2);
  });
});
