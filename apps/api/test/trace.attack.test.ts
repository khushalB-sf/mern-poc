/**
 * T-39 QA: attacks on the correlation id, written as tests that assert the SECURE behaviour. Complements trace.test.ts (which
 * covers the parser table and the happy path) with: every error class carries the id, concurrent requests do not share it, raw
 * HTTP oddities (two header lines, an oversized header), no id in any body (SEC-04), and the real unhandled-500 path.
 */
import { writeFileSync } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildWorld, cookieFor, makeApp, makeDb, resetDb, type World } from './helpers.js';

const db = makeDb();
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const TRACE = '1af7651916cd43dd8448eb211c80319c';
const SPAN = 'c7ad6b7169203331';
const VALID = `00-${TRACE}-${SPAN}-01`;
const entries = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const BIG = 'x'.repeat(150_000);

type Send = (app: ReturnType<typeof makeApp>['app']) => request.Test;
const cookie = (id: string) => ['Cookie', cookieFor(id)] as const;

// Each case is one class of failure a real client can hit. The id must survive every one of them.
const CLASSES: [string, number, Send, Record<string, string>?][] = [
  [
    '400 validation',
    400,
    (a) =>
      request(a)
        .post('/api/questions')
        .set(...cookie(world.users.authorAcme.id))
        .send({}),
  ],
  [
    '400 NUL byte in the query',
    400,
    (a) =>
      request(a)
        .get('/api/questions?q=a%00b')
        .set(...cookie(world.users.authorAcme.id)),
  ],
  [
    '400 invalid JSON',
    400,
    (a) =>
      request(a)
        .post('/api/questions')
        .set(...cookie(world.users.authorAcme.id))
        .set('Content-Type', 'application/json')
        .send('{"text": '),
  ],
  ['401 no credentials', 401, (a) => request(a).get('/api/auth/me')],
  [
    '403 wrong role on an admin route',
    403,
    (a) =>
      request(a)
        .get('/api/admin/users')
        .set(...cookie(world.users.authorAcme.id)),
  ],
  [
    '403 foreign Origin (CSRF check)',
    403,
    (a) =>
      request(a)
        .post('/api/auth/login')
        .set('Origin', 'https://evil.example')
        .send({ email: 'a@b.c', password: 'x' }),
  ],
  ['404 unknown route', 404, (a) => request(a).get('/api/nope')],
  [
    '413 body over the limit',
    413,
    (a) =>
      request(a)
        .post('/api/questions')
        .set(...cookie(world.users.authorAcme.id))
        .send({ text: BIG }),
  ],
];

describe('the id survives every error class: header, log lines, and never in a body', () => {
  it.each(CLASSES)('%s', async (_name, status, send) => {
    const { app, lines } = makeApp(db, {
      RATE_LIMIT_API_PER_MIN: '1000',
      RATE_LIMIT_OTHER_PER_MIN: '1000',
    });
    const res = await send(app).set('traceparent', VALID);
    expect(res.status).toBe(status);
    expect(res.headers['x-trace-id']).toBe(TRACE);
    const out = entries(lines);
    expect(out.length).toBeGreaterThan(0);
    for (const e of out) expect(e.traceId, String(e.msg)).toBe(TRACE);
    expect(out.map((e) => e.msg)).toContain('request completed');
    expect(res.text).not.toContain(TRACE); // SEC-04: no id in a body
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('429 from the per-user limiter', async () => {
    const { app, lines } = makeApp(db, { RATE_LIMIT_API_PER_MIN: '1' });
    const get = () =>
      request(app)
        .get('/api/questions')
        .set(...cookie(world.users.authorAcme.id))
        .set('traceparent', VALID);
    await get();
    lines.length = 0;
    const res = await get();
    expect(res.status).toBe(429);
    expect(res.headers['x-trace-id']).toBe(TRACE);
    for (const e of entries(lines)) expect(e.traceId).toBe(TRACE);
    expect(res.text).not.toContain(TRACE);
  });

  it('a real unhandled 500 (a failing database trigger): header, the "unhandled error" line and the request logger line carry the id; the body leaks nothing', async () => {
    await db.$executeRaw`CREATE OR REPLACE FUNCTION fail_audit_t39() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom-t39-secret'; END $$ LANGUAGE plpgsql`;
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_audit_t39_trg ON audit_event`;
    await db.$executeRaw`CREATE TRIGGER fail_audit_t39_trg BEFORE INSERT ON audit_event FOR EACH ROW WHEN (NEW.type = 'QUESTION_CREATED') EXECUTE FUNCTION fail_audit_t39()`;
    try {
      const { app, lines } = makeApp(db, { RATE_LIMIT_API_PER_MIN: '1000' });
      const res = await request(app)
        .post('/api/questions')
        .set(...cookie(world.users.authorA.id))
        .set('traceparent', VALID)
        .send({ text: 'A question whose audit write fails on purpose?' });
      expect(res.status).toBe(500);
      expect(res.headers['x-trace-id']).toBe(TRACE);
      expect(res.body).toEqual({ error: { code: 'INTERNAL', message: 'Internal server error' } });
      expect(res.text).not.toMatch(/boom|trigger|prisma|stack|at /i);
      const out = entries(lines);
      const msgs = out.map((e) => e.msg);
      expect(msgs).toContain('unhandled error');
      expect(msgs).toContain('request errored'); // pino-http's own line for a failed request
      for (const e of out) expect(e.traceId, String(e.msg)).toBe(TRACE);
    } finally {
      await db.$executeRaw`DROP TRIGGER IF EXISTS fail_audit_t39_trg ON audit_event`;
      await db.$executeRaw`DROP FUNCTION IF EXISTS fail_audit_t39()`;
    }
  });
});

describe('no cross-talk between concurrent requests', () => {
  it('40 parallel requests with 40 different ids: each response, and each reqId in the log, pairs with its own id only', async () => {
    const { app, lines } = makeApp(db, { RATE_LIMIT_OTHER_PER_MIN: '1000' });
    const ids = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(32, 'a'));
    const results = await Promise.all(
      ids.map((id, i) =>
        request(app)
          .get(i % 2 ? '/api/auth/me' : '/api/tags')
          .set(...cookie(world.users.authorAcme.id))
          .set('traceparent', `00-${id}-${SPAN}-01`),
      ),
    );
    results.forEach((r, i) => expect(r.headers['x-trace-id']).toBe(ids[i]));
    const byReq = new Map<unknown, Set<unknown>>();
    for (const e of entries(lines)) {
      const reqId = e.reqId;
      byReq.set(reqId, (byReq.get(reqId) ?? new Set()).add(e.traceId));
    }
    expect(byReq.size).toBe(40);
    for (const s of byReq.values()) expect(s.size).toBe(1); // one request, one id on every line
    const seen = new Set([...byReq.values()].map((s) => [...s][0]));
    expect(seen).toEqual(new Set(ids));
  });

  it('two users sending the SAME id: both are accepted as given (the id is a label, not an identity) and neither response shows the other user', async () => {
    const { app, lines } = makeApp(db, { RATE_LIMIT_OTHER_PER_MIN: '1000' });
    const [a, b] = await Promise.all(
      [world.users.authorAcme, world.users.authorGlobex].map((u) =>
        request(app)
          .get('/api/auth/me')
          .set(...cookie(u.id))
          .set('traceparent', VALID),
      ),
    );
    expect(a!.headers['x-trace-id']).toBe(TRACE);
    expect(b!.headers['x-trace-id']).toBe(TRACE);
    expect(a!.body.user.email).not.toBe(b!.body.user.email);
    expect(entries(lines).filter((e) => e.msg === 'request completed')).toHaveLength(2);
  });
});

describe('raw HTTP: what supertest cannot send', () => {
  /** Writes the request bytes as they are and returns the raw response head: no client library tidies the headers first. */
  const rawSend = (app: ReturnType<typeof makeApp>['app'], requestText: string) =>
    new Promise<string>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const sock = net.connect((server.address() as AddressInfo).port, '127.0.0.1', () =>
          sock.write(requestText),
        );
        let got = '';
        const done = () => {
          sock.destroy();
          server.close();
          resolve(got);
        };
        sock.on('data', (d) => {
          got += d;
          if (got.includes('\r\n\r\n')) done();
        });
        sock.on('error', done);
        sock.on('close', done);
      });
    });
  const head = (name: string, value: string) => `${name}: ${value}\r\n`;
  const status = (r: string) => Number(/^HTTP\/1\.1 (\d{3})/.exec(r)?.[1] ?? 0);
  const header = (r: string, name: string) => new RegExp(`^${name}: (.*)\\r$`, 'im').exec(r)?.[1];

  it('two separate traceparent header lines are joined by Node and rejected: a fresh id, never either of the two', async () => {
    const { app, lines } = makeApp(db);
    const other = `00-${'e'.repeat(32)}-${'d'.repeat(16)}-01`;
    const res = await rawSend(
      app,
      `GET /api/auth/me HTTP/1.1\r\nHost: x\r\n${head('traceparent', VALID)}${head('traceparent', other)}Connection: close\r\n\r\n`,
    );
    expect(status(res)).toBe(401);
    const id = header(res, 'x-trace-id')!;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect([TRACE, 'e'.repeat(32)]).not.toContain(id);
    expect(lines.join('')).not.toContain(SPAN);
  });

  it('a valid header is not written to the log verbatim (redacted), only the validated id is', async () => {
    const { app, lines } = makeApp(db);
    await request(app).get('/api/auth/me').set('traceparent', VALID);
    const out = lines.join('');
    expect(out).not.toContain(VALID);
    expect(out).not.toContain(SPAN); // the span id is part of the header, not of the id we keep
    expect(out).toContain(TRACE); // as traceId
  });

  it("a header above Node's size limit is refused by the HTTP parser (431) and the server keeps serving the next request", async () => {
    const { app } = makeApp(db);
    const huge = await rawSend(
      app,
      `GET /api/health HTTP/1.1\r\nHost: x\r\n${head('traceparent', 'a'.repeat(100_000))}Connection: close\r\n\r\n`,
    );
    expect(status(huge)).toBe(431);
    const next = await rawSend(
      app,
      `GET /api/health HTTP/1.1\r\nHost: x\r\n${head('traceparent', VALID)}Connection: close\r\n\r\n`,
    );
    expect(status(next)).toBe(200);
    expect(header(next, 'x-trace-id')).toBe(TRACE);
  });
});

describe('probe suppression (subtask 2) cannot be used to hide real traffic', () => {
  it('successful probes write no access line, but every one still answers with an id and still gets counted', async () => {
    const { app, lines } = makeApp(db);
    for (let i = 0; i < 25; i++) {
      const res = await request(app).get('/api/health/live').set('traceparent', VALID);
      expect(res.status).toBe(200);
      expect(res.headers['x-trace-id']).toBe(TRACE);
    }
    expect(lines).toHaveLength(0);
  });

  it.each(['/api/health/live/../questions', '/api/healthx', '/api/health/ready/x', '/api//health'])(
    'a path that only looks like a probe (%s) is still logged',
    async (path) => {
      const { app, lines } = makeApp(db);
      const res = await request(app).get(path);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(lines.length).toBeGreaterThan(0);
    },
  );
});

// QA finding F3 (fixed): probes are unauthenticated and run `SELECT 1` each. Subtask 2 removed the access-log line of a successful
// probe, so a flood was visible only as a metrics counter and nothing refused it. Now the probes have a per-IP limit
// (RATE_LIMIT_PROBE_PER_MIN) and a refused probe is a 429, which is logged like any other failure.
describe('F3 (fixed): an anonymous flood of /api/health/ready', () => {
  it('is limited, and the refusals are logged', async () => {
    const { app, lines } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '5' });
    const statuses = await Promise.all(
      Array.from({ length: 300 }, async () => (await request(app).get('/api/health/ready')).status),
    );
    const refused = statuses.filter((s) => s === 429).length;
    const warnLines = lines.filter((l) => JSON.parse(l).level === 40).length; // 40 = warn; counted before the evidence request below
    if (process.env.QA_EVIDENCE_DIR) {
      const last = await request(app).get('/api/health/ready');
      const head = Object.entries(last.headers).map(([k, v]) => `${k}: ${v}`);
      writeFileSync(
        `${process.env.QA_EVIDENCE_DIR}/F3-request-response.http`,
        `# 300 concurrent anonymous requests, then one more (shown). Limit in this app: RATE_LIMIT_PROBE_PER_MIN=5\n# status counts over the 300: ${JSON.stringify(Object.fromEntries([...new Set(statuses)].map((c) => [c, statuses.filter((s) => s === c).length])))}\n# log lines written for all 301 requests: ${lines.length}\n\nGET /api/health/ready HTTP/1.1\n\nHTTP/1.1 ${last.status}\n${head.join('\n')}\n\n${JSON.stringify(last.body)}\n`,
      );
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(5);
    expect(refused).toBe(295);
    expect(warnLines).toBe(295);
  });

  it('the requests are at least counted by the metrics middleware', async () => {
    const { app } = makeApp(db, { METRICS_TOKEN: 'qa-metrics-token-0123456789' });
    for (let i = 0; i < 10; i++) await request(app).get('/api/health/ready');
    const m = await request(app)
      .get('/api/metrics')
      .set('Authorization', 'Bearer qa-metrics-token-0123456789');
    expect(m.status).toBe(200);
    expect(m.text).toMatch(/health/);
  });
});
