import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/http/app.js';
import type { MailMessage } from '../src/modules/mail/mailer.js';
import { createMailDelivery } from '../src/modules/registration/mail.js';
import type { MailJob, Notifier, QueueJob } from '../src/queue.js';
import {
  PASSWORD,
  buildWorld,
  captureLogger,
  cookieFor,
  makeDb,
  resetDb,
  testConfig,
  type World,
} from './helpers.js';

const db = makeDb();
let world: World;
let sent: MailMessage[];

const build = (over: Record<string, string> = {}, extra: { notifier?: Notifier } = {}) =>
  createApp({
    config: testConfig({ APP_BASE_URL: 'http://app.test', ...over }),
    logger: captureLogger().logger,
    db,
    mail: async (m) => {
      sent.push(m);
    },
    ...extra,
  });
let app = build();

beforeAll(() => resetDb(db));
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  sent = [];
  app = build();
});
afterAll(() => db.$disconnect());

const NEW = { email: 'newbie@test.dev', name: 'Newbie', password: 'Newbie-Passw0rd!' };
const register = (body: object = NEW) => request(app).post('/api/auth/register').send(body);
const login = (email = NEW.email, password = NEW.password) =>
  request(app).post('/api/auth/login').send({ email, password });
const admin = () => ({ Cookie: cookieFor(world.users.admin.id) });
const tokenIn = (m: MailMessage) => /token=([\w-]+)/.exec(m.text)![1]!;
const mailTo = (to: string) => sent.filter((m) => m.to === to);
/** Mail is sent after the response (never awaited by the request), so a test waits for it. */
const mailArrives = (to: string, n = 1) => vi.waitFor(() => expect(mailTo(to)).toHaveLength(n));
const user = (email = NEW.email) => db.appUser.findUniqueOrThrow({ where: { email } });
const settle = () => new Promise((r) => setTimeout(r, 150));

/** Registered and email confirmed: waiting for an admin. */
async function registerAndVerify() {
  expect((await register()).status).toBe(202);
  await mailArrives(NEW.email);
  const res = await request(app)
    .post('/api/auth/verify-email')
    .send({ token: tokenIn(mailTo(NEW.email)[0]!) });
  expect(res.status).toBe(200);
  return user();
}

describe('register', () => {
  it('makes a plain USER who cannot sign in, and mails a confirmation link', async () => {
    const res = await register();
    expect(res.status).toBe(202);
    const u = await user();
    expect(u).toMatchObject({ role: 'USER', status: 'PENDING_VERIFICATION', active: false });

    await mailArrives(NEW.email);
    const mail = mailTo(NEW.email)[0]!;
    expect(mail.text).toContain('http://app.test/verify-email?token=');
    // Only a hash is stored, never the token the person holds.
    const stored = (await user()).verifyTokenHash;
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(mail.text).not.toContain(stored!);

    expect((await login()).status).toBe(403);
    expect((await login()).body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect((await login(NEW.email, 'wrong-password')).status).toBe(401);
  });

  it('refuses a role in the body, whoever sends it', async () => {
    const res = await register({ ...NEW, role: 'ADMIN' });
    expect(res.status).toBe(400);
    expect(await db.appUser.count({ where: { email: NEW.email } })).toBe(0);
  });

  it('answers the same for an email that is already registered, and sends nothing', async () => {
    const fresh = await register();
    await mailArrives(NEW.email);
    const again = await register({ ...NEW, name: 'Someone else' });
    const existing = await register({ ...NEW, email: world.users.plain.email });
    for (const r of [again, existing]) {
      expect(r.status).toBe(fresh.status);
      expect(r.body).toEqual(fresh.body);
    }
    await settle();
    expect(sent).toHaveLength(1);
    expect(await db.appUser.count({ where: { email: NEW.email } })).toBe(1);
    expect((await user(world.users.plain.email)).name).toBe('plain'); // untouched
  });

  it('writes an audit row without the email', async () => {
    await register();
    const [e] = await db.auditEvent.findMany({ where: { type: 'USER_REGISTERED' } });
    expect(e!.actorId).toBe((await user()).id);
    expect(JSON.stringify(e!.payload)).not.toContain(NEW.email);
  });

  it('is rate limited per address', async () => {
    app = build({ RATE_LIMIT_REGISTER_PER_HOUR: '2' });
    const statuses = [];
    for (let i = 0; i < 3; i++)
      statuses.push((await register({ ...NEW, email: `n${i}@test.dev` })).status);
    expect(statuses).toEqual([202, 202, 429]);
  });

  it('does not exist where the server cannot send mail', async () => {
    const noMail = createApp({
      config: testConfig(),
      logger: captureLogger().logger,
      db,
    });
    for (const [path, body] of [
      ['/api/auth/register', NEW],
      ['/api/auth/verify-email', { token: 'x'.repeat(30) }],
      ['/api/auth/resend-verification', { email: NEW.email }],
    ] as const) {
      expect((await request(noMail).post(path).send(body)).status).toBe(404);
    }
    expect(await db.appUser.count({ where: { email: NEW.email } })).toBe(0);
  });
});

describe('verify email', () => {
  it('moves the account to PENDING_APPROVAL, once, and tells the admins', async () => {
    const u = await registerAndVerify();
    expect(u).toMatchObject({ status: 'PENDING_APPROVAL', active: false, verifyTokenHash: null });
    expect(u.emailVerifiedAt).not.toBeNull();
    await mailArrives(world.users.admin.email);
    expect(mailTo(world.users.admin.email)[0]!.subject).toMatch(/waiting for approval/);
    expect(await db.auditEvent.count({ where: { type: 'USER_EMAIL_VERIFIED' } })).toBe(1);

    const spent = tokenIn(mailTo(NEW.email)[0]!);
    const replay = await request(app).post('/api/auth/verify-email').send({ token: spent });
    expect(replay.status).toBe(400);
    expect(replay.body.error.code).toBe('INVALID_TOKEN');
    expect((await login()).body.error.code).toBe('PENDING_APPROVAL');
  });

  it('refuses an unknown token and an expired one', async () => {
    await register();
    await mailArrives(NEW.email);
    const token = tokenIn(mailTo(NEW.email)[0]!);
    const verify = (t: string) => request(app).post('/api/auth/verify-email').send({ token: t });
    expect((await verify('z'.repeat(43))).status).toBe(400);
    await db.appUser.update({
      where: { email: NEW.email },
      data: { verifyTokenExpiresAt: new Date(Date.now() - 1000) },
    });
    expect((await verify(token)).status).toBe(400);
    expect((await user()).status).toBe('PENDING_VERIFICATION');
  });

  it('is a POST: a GET (a mail scanner opening the link) spends nothing', async () => {
    await register();
    await mailArrives(NEW.email);
    const token = tokenIn(mailTo(NEW.email)[0]!);
    await request(app).get(`/api/auth/verify-email?token=${token}`);
    expect((await user()).status).toBe('PENDING_VERIFICATION');
  });

  it('two requests with one link: one wins', async () => {
    await register();
    await mailArrives(NEW.email);
    const token = tokenIn(mailTo(NEW.email)[0]!);
    const statuses = (
      await Promise.all(
        [1, 2, 3].map(() => request(app).post('/api/auth/verify-email').send({ token })),
      )
    )
      .map((r) => r.status)
      .sort();
    expect(statuses).toEqual([200, 400, 400]);
    expect(await db.auditEvent.count({ where: { type: 'USER_EMAIL_VERIFIED' } })).toBe(1);
  });
});

describe('resend', () => {
  it('sends a new link and ends the old one', async () => {
    await register();
    await mailArrives(NEW.email);
    const old = tokenIn(mailTo(NEW.email)[0]!);
    expect(
      (await request(app).post('/api/auth/resend-verification').send({ email: NEW.email })).status,
    ).toBe(202);
    await mailArrives(NEW.email, 2);
    const fresh = tokenIn(mailTo(NEW.email)[1]!);
    expect(fresh).not.toBe(old);
    expect((await request(app).post('/api/auth/verify-email').send({ token: old })).status).toBe(
      400,
    );
    expect((await request(app).post('/api/auth/verify-email').send({ token: fresh })).status).toBe(
      200,
    );
  });

  it('answers the same and sends nothing for an unknown or an already confirmed email', async () => {
    const known = await request(app)
      .post('/api/auth/resend-verification')
      .send({ email: NEW.email });
    const confirmed = await request(app)
      .post('/api/auth/resend-verification')
      .send({ email: world.users.plain.email });
    expect(confirmed.status).toBe(known.status);
    expect(confirmed.body).toEqual(known.body);
    await settle();
    expect(sent).toHaveLength(0);
  });
});

describe('admin decides', () => {
  it('approve: the user can sign in and is told', async () => {
    const u = await registerAndVerify();
    const res = await request(app).post(`/api/admin/users/${u.id}/approve`).set(admin());
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ status: 'ACTIVE', active: true });
    await mailArrives(NEW.email, 2);
    expect(mailTo(NEW.email)[1]!.subject).toMatch(/approved/);
    expect((await login()).status).toBe(200);
    expect(await db.auditEvent.count({ where: { type: 'USER_APPROVED' } })).toBe(1);
    // a second approval is a conflict, not a second audit row
    expect((await request(app).post(`/api/admin/users/${u.id}/approve`).set(admin())).status).toBe(
      409,
    );
  });

  it('reject: signed out for good, told why, the email stays taken; an admin can still approve', async () => {
    const u = await registerAndVerify();
    const res = await request(app)
      .post(`/api/admin/users/${u.id}/reject`)
      .set(admin())
      .send({ reason: 'Not a Simform address' });
    expect(res.body.user.status).toBe('REJECTED');
    await mailArrives(NEW.email, 2);
    expect(mailTo(NEW.email)[1]!.text).toContain('Not a Simform address');
    expect((await login()).body.error.code).toBe('REGISTRATION_REJECTED');

    await register(); // same email: the same answer, and still one rejected account
    await settle();
    expect(await db.appUser.count({ where: { email: NEW.email } })).toBe(1);
    expect((await user()).status).toBe('REJECTED');

    expect((await request(app).post(`/api/admin/users/${u.id}/approve`).set(admin())).status).toBe(
      200,
    );
    expect((await login()).status).toBe(200);
  });

  it('cannot decide an account that is not waiting, or that does not exist', async () => {
    await register(); // still PENDING_VERIFICATION: the email is not confirmed
    const u = await user();
    expect((await request(app).post(`/api/admin/users/${u.id}/approve`).set(admin())).status).toBe(
      409,
    );
    expect((await request(app).post(`/api/admin/users/${u.id}/reject`).set(admin())).status).toBe(
      409,
    );
    expect(
      (await request(app).post(`/api/admin/users/${world.users.plain.id}/reject`).set(admin()))
        .status,
    ).toBe(409);
    const ghost = '11111111-1111-4111-8111-111111111111';
    expect((await request(app).post(`/api/admin/users/${ghost}/approve`).set(admin())).status).toBe(
      404,
    );
  });

  it('is for admins only', async () => {
    const u = await registerAndVerify();
    const as = (id: string) => ({ Cookie: cookieFor(id) });
    for (const who of [world.users.plain, world.users.authorA, world.users.reviewer]) {
      for (const action of ['approve', 'reject']) {
        const res = await request(app).post(`/api/admin/users/${u.id}/${action}`).set(as(who.id));
        expect(res.status).toBe(403);
      }
    }
    expect((await request(app).post(`/api/admin/users/${u.id}/approve`)).status).toBe(401);
    expect((await user()).status).toBe('PENDING_APPROVAL');
  });

  it('two admins deciding at once make one decision', async () => {
    const u = await registerAndVerify();
    const statuses = (
      await Promise.all([
        request(app).post(`/api/admin/users/${u.id}/approve`).set(admin()),
        request(app).post(`/api/admin/users/${u.id}/reject`).set(admin()),
      ])
    )
      .map((r) => r.status)
      .sort();
    expect(statuses).toEqual([200, 409]);
    expect(
      await db.auditEvent.count({ where: { type: { in: ['USER_APPROVED', 'USER_REJECTED'] } } }),
    ).toBe(1);
  });

  it('lists registrations by status', async () => {
    await registerAndVerify();
    const res = await request(app).get('/api/admin/users?status=PENDING_APPROVAL').set(admin());
    expect(res.body.items.map((i: { email: string }) => i.email)).toEqual([NEW.email]);
    expect(res.body.items[0]).toMatchObject({ status: 'PENDING_APPROVAL', active: false });
  });
});

describe('disable and enable', () => {
  it('disable ends the session at once; enable lets the person back in', async () => {
    const u = await registerAndVerify();
    await request(app).post(`/api/admin/users/${u.id}/approve`).set(admin());
    const session = await login();
    const cookies = (session.headers['set-cookie'] as unknown as string[]).map(
      (c) => c.split(';')[0]!,
    );
    const me = () => request(app).get('/api/auth/me').set('Cookie', cookies);
    expect((await me()).status).toBe(200);

    const off = await request(app)
      .patch(`/api/admin/users/${u.id}`)
      .set(admin())
      .send({ active: false });
    expect(off.body.user).toMatchObject({ status: 'DISABLED', active: false });
    expect((await me()).status).toBe(401); // the same access token, one request later
    const blocked = await login();
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('ACCOUNT_DISABLED');
    expect((await login(NEW.email, 'wrong-password')).status).toBe(401);

    const on = await request(app)
      .patch(`/api/admin/users/${u.id}`)
      .set(admin())
      .send({ active: true });
    expect(on.body.user).toMatchObject({ status: 'ACTIVE', active: true });
    expect((await login()).status).toBe(200);
    expect(await db.auditEvent.count({ where: { type: 'USER_DISABLED' } })).toBe(1);
    expect(await db.auditEvent.count({ where: { type: 'USER_ENABLED' } })).toBe(1);
  });

  it('"enable" cannot skip the email step or the decision', async () => {
    await register();
    const pendingEmail = await user();
    const verified = await registerAndVerifyOther();
    for (const id of [pendingEmail.id, verified.id]) {
      const res = await request(app)
        .patch(`/api/admin/users/${id}`)
        .set(admin())
        .send({ active: true });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NOT_DISABLED');
    }
  });

  async function registerAndVerifyOther() {
    const other = { ...NEW, email: 'other@test.dev' };
    await register(other);
    await mailArrives(other.email);
    await request(app)
      .post('/api/auth/verify-email')
      .send({ token: tokenIn(mailTo(other.email)[0]!) });
    return user(other.email);
  }

  it('a deleted account still gets the same 401 as a stranger', async () => {
    await db.appUser.update({
      where: { id: world.users.plain.id },
      data: { deletedAt: new Date() },
    });
    const res = await login(world.users.plain.email, PASSWORD);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });
});

describe('active follows status in the database', () => {
  it('whichever column a writer changes, the other follows; a contradiction is refused', async () => {
    const id = world.users.plain.id;
    const row = () => db.appUser.findUniqueOrThrow({ where: { id } });
    await db.appUser.update({ where: { id }, data: { active: false } }); // an old writer
    expect(await row()).toMatchObject({ active: false, status: 'DISABLED' });
    await db.appUser.update({ where: { id }, data: { active: true } });
    expect(await row()).toMatchObject({ active: true, status: 'ACTIVE' });
    await db.appUser.update({ where: { id }, data: { status: 'REJECTED' } }); // new code
    expect(await row()).toMatchObject({ active: false, status: 'REJECTED' });
    // both columns change, to values that contradict each other: the CHECK refuses it
    await expect(
      db.appUser.update({ where: { id }, data: { status: 'DISABLED', active: true } }),
    ).rejects.toThrow();
    const created = await db.appUser.create({
      data: { email: 'legacy@test.dev', name: 'L', passwordHash: 'x', active: false },
    });
    expect(created.status).toBe('DISABLED');
  });
});

describe('mail delivery', () => {
  const fakeNotifier = (enqueue: Notifier['enqueue']): Notifier => ({
    enqueue,
    counts: async () => ({ waiting: 0, dead: 0 }),
    close: async () => undefined,
  });

  it('with a queue, only a job is added: the user and the kind, no address, no token', async () => {
    const jobs: { data: QueueJob; key: string }[] = [];
    app = build({}, { notifier: fakeNotifier(async (data, key) => void jobs.push({ data, key })) });
    await register();
    await vi.waitFor(() => expect(jobs).toHaveLength(1));
    const u = await user();
    expect(jobs[0]!.data).toEqual({ kind: 'mail', mail: 'verify', userId: u.id });
    expect(jobs[0]!.key).not.toContain(':');
    expect(sent).toHaveLength(0); // sending is the worker's job

    // The worker's side: the same job, delivered.
    await createMailDelivery(
      db,
      testConfig({ APP_BASE_URL: 'http://app.test' }),
      async (m) => void sent.push(m),
    )(jobs[0]!.data as MailJob);
    expect(mailTo(NEW.email)[0]!.text).toContain('/verify-email?token=');
    // Asking again is a new job id, so the queue (which remembers finished ids for an hour) does not drop it.
    await request(app).post('/api/auth/resend-verification').send({ email: NEW.email });
    await vi.waitFor(() => expect(jobs).toHaveLength(2));
    expect(jobs[1]!.key).not.toBe(jobs[0]!.key);
  });

  it('when the queue is down the mail is sent directly, and the request is not affected', async () => {
    app = build(
      {},
      { notifier: fakeNotifier(async () => Promise.reject(new Error('redis down'))) },
    );
    expect((await register()).status).toBe(202);
    await mailArrives(NEW.email);
  });

  it('a mail server that refuses does not fail the registration or the approval', async () => {
    const broken = createApp({
      config: testConfig({ APP_BASE_URL: 'http://app.test' }),
      logger: captureLogger().logger,
      db,
      mail: async () => Promise.reject(new Error('smtp refused')),
    });
    expect((await request(broken).post('/api/auth/register').send(NEW)).status).toBe(202);
    const u = await user();
    expect(u.status).toBe('PENDING_VERIFICATION');
    await db.appUser.update({ where: { id: u.id }, data: { status: 'PENDING_APPROVAL' } });
    const res = await request(broken).post(`/api/admin/users/${u.id}/approve`).set(admin());
    expect(res.status).toBe(200);
  });

  it('a job that waited acts on what is true now: no verification mail for someone already confirmed', async () => {
    await db.appUser.update({
      where: { id: world.users.plain.id },
      data: { status: 'PENDING_APPROVAL' },
    });
    const deliver = createMailDelivery(db, testConfig(), async (m) => void sent.push(m));
    await deliver({ kind: 'mail', mail: 'verify', userId: world.users.plain.id });
    await deliver({ kind: 'mail', mail: 'approved', userId: world.users.plain.id });
    expect(sent).toHaveLength(0);
  });

  it('the typed name and reason stay on one line in plain text', async () => {
    const mailer = createMailDelivery(db, testConfig(), async (m) => void sent.push(m));
    await db.appUser.update({
      where: { id: world.users.plain.id },
      data: { status: 'REJECTED', name: 'Eve\nBcc: boss@x.dev' },
    });
    await mailer({
      kind: 'mail',
      mail: 'rejected',
      userId: world.users.plain.id,
      reason: 'a\n\nb',
    });
    expect(sent[0]!.subject).toBe('Your registration was not approved');
    expect(sent[0]!.text).toContain('Hello Eve Bcc: boss@x.dev,');
    expect(sent[0]!.text).toContain('Reason given: a b');
  });
});
