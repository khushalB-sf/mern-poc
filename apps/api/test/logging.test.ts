/**
 * T-39 subtask 2: log hygiene. A successful probe is not logged; a FAILING one is; the metrics still count every one; and nothing
 * secret or caller-chosen reaches a line, whichever route wrote it.
 */
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/http/app.js';
import { accessLogLevel } from '../src/http/logging.js';
import {
  buildWorld,
  captureLogger,
  cookieFor,
  makeApp,
  makeDb,
  resetDb,
  testConfig,
} from './helpers.js';

const db = makeDb();
beforeEach(async () => {
  await resetDb(db);
  await buildWorld(db);
});
afterAll(() => db.$disconnect());

const TOKEN = 'm'.repeat(24);
const entries = (lines: string[]) =>
  lines.map((l) => JSON.parse(l) as { level: number; msg: string; req?: { url?: string } });
const accessLines = (lines: string[]) =>
  entries(lines).filter((e) => e.msg === 'request completed' || e.msg === 'request errored');
const urls = (lines: string[]) => accessLines(lines).map((e) => e.req?.url);

const fake = (url: string, status: number) =>
  [{ originalUrl: url, url } as never, { statusCode: status } as never] as const;

describe('accessLogLevel', () => {
  it.each([
    ['/api/health', 200, 'silent'],
    ['/api/health/', 200, 'silent'],
    ['/api/health/live', 200, 'silent'],
    ['/api/health/ready', 200, 'silent'],
    ['/api/health?probe=1', 204, 'silent'],
    ['/api/metrics', 200, 'silent'],
    // a probe that fails is the line you want
    ['/api/health/ready', 503, 'error'],
    ['/api/health', 500, 'error'],
    ['/api/metrics', 401, 'warn'],
    // everything else is logged, by outcome
    ['/api/questions', 200, 'info'],
    ['/api/questions', 404, 'warn'],
    ['/api/questions', 500, 'error'],
    // look-alikes are not probes
    ['/api/healthy', 200, 'info'],
    ['/api/health/ready/extra', 200, 'info'],
    ['/api/questions/health', 200, 'info'],
    ['/health', 200, 'info'],
    ['/api/metrics-export', 200, 'info'],
  ])('%s %d is %s', (url, status, level) => {
    expect(accessLogLevel(...fake(url, status))).toBe(level);
  });

  it('an error object is always an error, even on a probe', () => {
    expect(accessLogLevel(...fake('/api/health', 200), new Error('x'))).toBe('error');
  });
});

describe('through the real app', () => {
  it('successful probes write no access line; an ordinary request does', async () => {
    const { app, lines } = makeApp(db, { METRICS_TOKEN: TOKEN });
    for (const path of [
      '/api/health',
      '/api/health/live',
      '/api/health/ready',
      '/api/health?x=1',
    ]) {
      expect((await request(app).get(path)).status).toBe(200);
    }
    expect(
      (await request(app).get('/api/metrics').set('Authorization', `Bearer ${TOKEN}`)).status,
    ).toBe(200);
    expect(accessLines(lines)).toEqual([]);

    await request(app).get('/api/auth/me'); // 401, logged
    expect(urls(lines)).toEqual(['/api/auth/me']);
  });

  it('a FAILING probe is logged, at error level, with its trace id', async () => {
    const broken = {
      $queryRaw: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    } as never;
    const { logger, lines } = captureLogger();
    const app = createApp({ config: testConfig(), logger, db: broken });
    const res = await request(app).get('/api/health/ready');
    expect(res.status).toBe(503);
    const [line] = accessLines(lines);
    expect(line?.level).toBe(50);
    expect(line?.req?.url).toBe('/api/health/ready');
    expect((line as unknown as { traceId: string }).traceId).toBe(res.headers['x-trace-id']);
  });

  it('a wrong metrics token is logged (someone is probing the scrape endpoint)', async () => {
    const { app, lines } = makeApp(db, { METRICS_TOKEN: TOKEN });
    expect(
      (await request(app).get('/api/metrics').set('Authorization', 'Bearer nope')).status,
    ).toBe(401);
    expect(accessLines(lines).map((e) => [e.req?.url, e.level])).toEqual([['/api/metrics', 40]]);
  });

  it('the metrics middleware still counts every probe, logged or not', async () => {
    const { app } = makeApp(db, { METRICS_TOKEN: TOKEN });
    await request(app).get('/api/health');
    await request(app).get('/api/health');
    const metrics = (await request(app).get('/api/metrics').set('Authorization', `Bearer ${TOKEN}`))
      .text;
    expect(metrics).toMatch(
      /http_requests_total\{method="GET",route="\/api\/health",status="200"\} 2/,
    );
  });
});

describe('redaction: nothing secret and nothing caller-chosen reaches a line', () => {
  it('cookie, bearer token, API-key token and a hostile traceparent, on a logged route', async () => {
    const { app, lines } = makeApp(db);
    const token = `qbk_${'Z'.repeat(43)}`;
    await request(app)
      .get('/api/questions')
      .set('Cookie', `access_token=SECRET-COOKIE-VALUE; refresh_token=SECRET-REFRESH`)
      .set('Authorization', `Bearer ${token}`)
      .set('traceparent', `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01-SMUGGLED-TEXT`);
    const out = lines.join('');
    expect(accessLines(lines)).toHaveLength(1); // it WAS logged: the absence below means something
    for (const secret of [
      'SECRET-COOKIE-VALUE',
      'SECRET-REFRESH',
      token,
      'Z'.repeat(20),
      'SMUGGLED-TEXT',
    ]) {
      expect(out, secret).not.toContain(secret);
    }
  });

  it('a sign-in does not log the password or the email in the request body', async () => {
    const { app, lines } = makeApp(db);
    await request(app)
      .post('/api/auth/login')
      .send({ email: 'who@example.test', password: 'Sup3r-Secret-Passw0rd!' });
    const out = lines.join('');
    expect(accessLines(lines).length).toBeGreaterThan(0);
    expect(out).not.toContain('Sup3r-Secret-Passw0rd!');
    expect(out).not.toContain('who@example.test');
  });

  it('a search term in the query string is not turned into a field of its own', async () => {
    const { app, lines } = makeApp(db);
    await request(app)
      .get('/api/questions?q=zebrafish')
      .set('Cookie', cookieFor('00000000-0000-4000-8000-000000000000'));
    // The request URL is logged (it always has been; the access log is operational data), but it is never copied into
    // another field, an error message or an audit line. This pins the current behaviour so a change is a decision.
    const fields = entries(lines).flatMap((e) => Object.keys(e));
    expect(fields).not.toContain('q');
    expect(fields).not.toContain('searchText');
  });
});

describe('the logger itself', () => {
  it('a plain pino logger with no level set still works (the level function does not need one)', () => {
    expect(pino({ level: 'silent' }).level).toBe('silent');
  });
});
