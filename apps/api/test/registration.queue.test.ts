/**
 * T-54: the registration emails on the real queue and the real worker (the same BullMQ queue as the review notifications, see
 * jobs.queue.test.ts, whose setup this follows). Needs a real Redis: REDIS_TEST_URL, as there. Skipped locally without it, an error in CI.
 */
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import pino from 'pino';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/http/app.js';
import type { MailMessage, SendMail } from '../src/modules/mail/mailer.js';
import { createMailDelivery } from '../src/modules/registration/mail.js';
import {
  DEAD_QUEUE,
  connectionFromUrl,
  createNotifier,
  startNotificationWorker,
} from '../src/queue.js';
import { buildWorld, makeDb, resetDb, testConfig } from './helpers.js';

const REDIS = process.env.REDIS_TEST_URL;
if (!REDIS && process.env.CI)
  throw new Error('REDIS_TEST_URL must be set in CI: the queue tests need a real Redis');
const maybe = REDIS ? describe : describe.skip;

const db = makeDb();
const closers: (() => Promise<unknown>)[] = [];
let prefix: string;
let sent: MailMessage[];
const config = testConfig({ APP_BASE_URL: 'http://app.test' });

beforeEach(async () => {
  await resetDb(db);
  await buildWorld(db);
  prefix = `qbtest-${randomUUID().slice(0, 8)}`;
  sent = [];
});
afterEach(async () => {
  await Promise.allSettled(closers.splice(0).map((c) => c()));
});
afterAll(() => db.$disconnect());

const NEW = { email: 'newbie@test.dev', name: 'Newbie', password: 'Newbie-Passw0rd!' };
const recorder: SendMail = async (m) => void sent.push(m);

/** The API side: a notifier that adds jobs. Its own `mail` is never called, because the queue is up. */
function api() {
  const notifier = createNotifier(REDIS!, { prefix, backoffMs: 20, attempts: 3 });
  closers.push(() => notifier.close());
  return createApp({
    config,
    logger: pino({ level: 'silent' }),
    db,
    notifier,
    mail: async () => Promise.reject(new Error('the API must not send when there is a queue')),
  });
}
/** The worker side: the same delivery the worker process builds from SMTP settings, with a sender the test controls. */
function worker(send: SendMail | undefined) {
  const w = startNotificationWorker(REDIS!, db, pino({ level: 'silent' }), {
    prefix,
    ...(send && { deliverMail: createMailDelivery(db, config, send) }),
  });
  closers.push(() => w.close());
}

maybe('registration mail on the queue', () => {
  it('the API adds a job and the worker sends the mail, with a token that works', async () => {
    const app = api();
    worker(recorder);
    expect((await request(app).post('/api/auth/register').send(NEW)).status).toBe(202);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
    expect(sent[0]).toMatchObject({ to: NEW.email, subject: 'Confirm your email address' });
    const token = /token=([\w-]+)/.exec(sent[0]!.text)![1]!;
    const res = await request(app).post('/api/auth/verify-email').send({ token });
    expect(res.status).toBe(200);
    // and the admin is told, by the worker too
    await vi.waitFor(() => expect(sent.map((m) => m.to)).toContain('admin@test.dev'), {
      timeout: 10_000,
    });
  });

  it('a mail server that fails once is retried, and the mail arrives', async () => {
    let calls = 0;
    const app = api();
    worker(async (m) => {
      if (++calls === 1) throw new Error('smtp: connection reset');
      sent.push(m);
    });
    await request(app).post('/api/auth/register').send(NEW);
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
    expect(calls).toBe(2);
  });

  it('a worker with no mail settings fails the job into the dead-letter queue, holding no address or token', async () => {
    const app = api();
    worker(undefined);
    await request(app).post('/api/auth/register').send(NEW);
    const dead = new Queue(DEAD_QUEUE, { connection: connectionFromUrl(REDIS!), prefix });
    closers.push(() => dead.close());
    await vi.waitFor(
      async () => expect(await dead.getJobCounts('waiting')).toMatchObject({ waiting: 1 }),
      {
        timeout: 10_000,
      },
    );
    const job = (await dead.getJobs(['waiting']))[0]!;
    expect(job.data).toMatchObject({ kind: 'mail', mail: 'verify', attempts: 3 });
    const text = JSON.stringify(job.data);
    expect(text).not.toContain(NEW.email);
    expect(text).not.toMatch(/token|password/i);
  });
});
