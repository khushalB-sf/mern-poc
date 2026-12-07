/**
 * T-39 subtask 1: the correlation id. The id is the trace id of a W3C `traceparent` header. It labels every log line of the
 * request and comes back in `X-Trace-Id`, while the server-made `X-Request-Id` stays untouched (its own tests are not edited).
 */
import fc from 'fast-check';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { newTraceId, parseTraceparent } from '../src/http/trace.js';
import { buildWorld, cookieFor, makeApp, makeDb, resetDb, type World } from './helpers.js';

const db = makeDb();
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const TRACE = '0af7651916cd43dd8448eb211c80319c';
const SPAN = 'b7ad6b7169203331';
const VALID = `00-${TRACE}-${SPAN}-01`;
const logged = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

describe('parseTraceparent: exactly the spec, nothing guessed', () => {
  it('accepts a valid header and returns both ids', () => {
    expect(parseTraceparent(VALID)).toEqual({ traceId: TRACE, spanId: SPAN });
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-00`)).toEqual({ traceId: TRACE, spanId: SPAN }); // "not sampled" is still a valid id
  });

  it('a later version is read like the spec says (and like the OpenTelemetry propagator): extra fields are dropped', () => {
    expect(parseTraceparent(`01-${TRACE}-${SPAN}-01`)).toEqual({ traceId: TRACE, spanId: SPAN });
    expect(parseTraceparent(`01-${TRACE}-${SPAN}-01-extra-fields`)).toEqual({
      traceId: TRACE,
      spanId: SPAN,
    });
  });

  it.each([
    ['upper-case hex', `00-${TRACE.toUpperCase()}-${SPAN}-01`],
    ['version ff (forbidden)', `ff-${TRACE}-${SPAN}-01`],
    ['a short trace id', `00-${TRACE.slice(1)}-${SPAN}-01`],
    ['a long trace id', `00-${TRACE}0-${SPAN}-01`],
    ['a short span id', `00-${TRACE}-${SPAN.slice(1)}-01`],
    ['an all-zero trace id', `00-${'0'.repeat(32)}-${SPAN}-01`],
    ['an all-zero span id', `00-${TRACE}-${'0'.repeat(16)}-01`],
    ['a field added after the flags of version 00', `${VALID}-extra`],
    ['a later version with text that does not start with a dash', `01-${TRACE}-${SPAN}-01extra`],
    ['a trailing newline', `${VALID}\n`],
    ['a trailing space', `${VALID} `],
    ['an escape sequence', `00-${TRACE}-${SPAN}-0\x1b[31m`],
    ['hex that is not hex', `00-${'g'.repeat(32)}-${SPAN}-01`],
    ['an empty string', ''],
    ['text', 'not-a-header'],
    ['a huge value', 'a'.repeat(20_000)],
    ['two headers joined by a comma', `${VALID}, ${VALID}`],
  ])('rejects %s', (_name, header) => {
    expect(parseTraceparent(header)).toBeNull();
  });

  it('rejects anything that is not a string', () => {
    for (const v of [undefined, null, 5, {}, [VALID], ['a', 'b']])
      expect(parseTraceparent(v)).toBeNull();
  });

  it('property: whatever comes in, what comes out is 32 lowercase hex characters or nothing, and never longer than the pattern', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        const r = parseTraceparent(s);
        if (r) {
          expect(r.traceId).toMatch(/^[0-9a-f]{32}$/);
          expect(r.spanId).toMatch(/^[0-9a-f]{16}$/);
          expect(s.length).toBeGreaterThanOrEqual(55);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('a generated id is valid input for the parser', () => {
    const id = newTraceId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(parseTraceparent(`00-${id}-${SPAN}-01`)?.traceId).toBe(id);
  });
});

describe('the id on the wire and in the logs', () => {
  it('a valid traceparent: the same id is in X-Trace-Id and on EVERY log line of that request, including the one the request logger writes at the end and an application line', async () => {
    const { app, lines } = makeApp(db, {
      RATE_LIMIT_API_PER_MIN: '1000',
      RATE_LIMIT_OTHER_PER_MIN: '1000',
    });
    const res = await request(app)
      .post('/api/questions')
      .set('Cookie', cookieFor(world.users.authorAcme.id))
      .set('traceparent', VALID)
      .send({ text: 'A question that makes the audit line log through the request logger?' });
    expect(res.status).toBe(201);
    expect(res.headers['x-trace-id']).toBe(TRACE);
    const entries = logged(lines);
    const msgs = entries.map((e) => e.msg);
    expect(msgs).toContain('audit'); // an application line, written through req.log
    expect(msgs).toContain('request completed'); // the logger's own line
    for (const e of entries) expect(e.traceId, String(e.msg)).toBe(TRACE);
  });

  it('with no header the server makes an id (32 hex), returns it, logs it, and the next request gets another', async () => {
    const { app, lines } = makeApp(db);
    // /api/auth/me: a 401 that is logged (a successful health probe is not, by design).
    const a = await request(app).get('/api/auth/me');
    const b = await request(app).get('/api/auth/me');
    expect(a.headers['x-trace-id']).toMatch(/^[0-9a-f]{32}$/);
    expect(b.headers['x-trace-id']).not.toBe(a.headers['x-trace-id']);
    const completed = logged(lines).filter((e) => e.msg === 'request completed');
    expect(completed.map((e) => e.traceId)).toEqual([
      a.headers['x-trace-id'],
      b.headers['x-trace-id'],
    ]);
  });

  it('the server-made request id is a different thing and does not change (a client one is still ignored)', async () => {
    const { app } = makeApp(db);
    const res = await request(app)
      .get('/api/health')
      .set('X-Request-Id', 'forged')
      .set('traceparent', VALID);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers['x-request-id']).not.toBe(TRACE);
    expect(res.headers['x-trace-id']).toBe(TRACE);
  });

  it('a hostile header never reaches the log or the response: a fresh id, one clean line, no failure', async () => {
    const { app, lines } = makeApp(db);
    const hostile = [
      'x'.repeat(8000),
      `00-${TRACE}-${SPAN}-0é`,
      '<script>alert(1)</script>',
      `${VALID}\tinjected`,
    ];
    for (const h of hostile) {
      lines.length = 0;
      const res = await request(app).get('/api/auth/me').set('traceparent', h);
      expect(res.status).toBe(401);
      expect(res.headers['x-trace-id']).toMatch(/^[0-9a-f]{32}$/);
      expect(res.headers['x-trace-id']).not.toBe(TRACE);
      const entries = logged(lines); // every line is still valid JSON
      expect(entries.filter((e) => e.msg === 'request completed')).toHaveLength(1);
      const out = lines.join('');
      expect(out).not.toContain('injected');
      expect(out).not.toContain('<script>');
      expect(out).not.toContain('x'.repeat(100));
    }
  });

  it('is sent back on errors too, so a failing request can be found', async () => {
    const { app } = makeApp(db);
    const res = await request(app).get('/api/nope').set('traceparent', VALID);
    expect(res.status).toBe(404);
    expect(res.headers['x-trace-id']).toBe(TRACE);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } }); // no id in the body (SEC-04)
  });
});
