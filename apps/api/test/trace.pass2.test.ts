/**
 * T-39 QA pass 2: attacks on the FIXES of pass 1 (F1 traceparent rule, F3 probe limiter), not on the feature as a whole.
 *
 *  F1  differential test of `parseTraceparent` against the installed OpenTelemetry propagator rule, restricted to what HTTP can
 *      deliver, plus a real-socket check of the one residual difference (a trailing/leading 0xA0 byte, "\s" in the SDK regex).
 *  F3  the probe limiter: boundary, shared bucket, key (TRUST_PROXY), numbering in a shared store, metrics label, what a hung
 *      store does to /health/live, whether a refusal is logged.
 *
 * Findings that are real defects are `it.fails` so the suite stays green; the report names each one.
 */
import { writeFileSync } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { parseTraceParent as sdkParse } from '@opentelemetry/core';
import fc from 'fast-check';
import type { Store } from 'express-rate-limit';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseTraceparent } from '../src/http/trace.js';
import { redisStoreFactory } from '../src/http/redisStore.js';
import { useRateLimitStore } from '../src/http/rateLimit.js';
import { buildWorld, cookieFor, makeApp, makeDb, resetDb, testEnv, type World } from './helpers.js';
import { ingest, logLines, prepareHarness, startApi, type Harness } from './telemetry.harness.js';

const db = makeDb();
let world: World;
beforeAll(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const T = '2af7651916cd43dd8448eb211c80319c';
const S = 'd7ad6b7169203331';
const EV = process.env.QA_EVIDENCE_DIR;

// ---------------------------------------------------------------------------------------------------------------------------
// F1: the rule must be the SDK's
// ---------------------------------------------------------------------------------------------------------------------------

/** What Node's HTTP parser does to a header value before any application code sees it: strip SP and HTAB at both ends. */
const nodeStrips = (v: string) => v.replace(/^[ \t]+|[ \t]+$/g, '');
const sdkId = (h: string) => sdkParse(h)?.traceId ?? null;
const ourId = (h: string) => parseTraceparent(h)?.traceId ?? null;

const hex = (n: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${n}}$`));
// One part is damaged at a time so that most draws are "almost valid", which is where two parsers disagree.
const part = (valid: fc.Arbitrary<string>, bad: string[]) =>
  fc.oneof({ weight: 6, arbitrary: valid }, { weight: 2, arbitrary: fc.constantFrom(...bad) });
const header = (edges: string[]) =>
  fc
    .tuple(
      part(hex(2), ['00', '01', '0a', 'fe', 'ff', '0A', 'f', '000', '']),
      part(hex(32), ['0'.repeat(32), T.toUpperCase(), T.slice(1), `${T}0`, '']),
      part(hex(16), ['0'.repeat(16), S.toUpperCase(), S.slice(1), `${S}0`, '']),
      part(hex(2), ['0A', 'g1', '1', '']),
      fc.oneof(
        { weight: 4, arbitrary: fc.constant('') },
        {
          weight: 2,
          arbitrary: fc.constantFrom(
            '-',
            '-x',
            '-extra-fields',
            '-\t',
            '-\x1b[31m',
            '-\x00',
            '-\x7f',
            'x',
            ' x',
          ),
        },
        {
          weight: 1,
          arbitrary: fc.string({
            unit: fc.constantFrom(...'-ab0 \t\x1b\x00\x7f\xe9'.split('')),
            maxLength: 40,
          }),
        },
        {
          weight: 1,
          arbitrary: fc.string({
            unit: fc
              .oneof(
                fc.integer({ min: 0x20, max: 0x7e }),
                fc.integer({ min: 0x80, max: 0xff }),
                fc.constant(9),
              )
              .filter((c) => c !== 0xa0)
              .map((c) => String.fromCharCode(c)),
            maxLength: 30,
          }),
        },
      ),
      fc.constantFrom(...edges),
      fc.constantFrom(...edges),
    )
    .map(([v, t, s, f, tail, lead, trail]) => `${lead}${v}-${t}-${s}-${f}${tail}${trail}`);

describe('F1 (fixed): parseTraceparent agrees with the OpenTelemetry propagator on everything HTTP can deliver', () => {
  it('differential, 20 000 headers: same trace id (or both refuse) after Node has stripped SP/HTAB', () => {
    fc.assert(
      fc.property(header(['', ' ', '\t']), (h) => {
        const delivered = nodeStrips(h);
        expect(ourId(delivered), JSON.stringify(h)).toBe(sdkId(delivered));
      }),
      { numRuns: 20_000 },
    );
  });

  it('the pass-1 table is still agreed on', () => {
    const rows = [
      `00-${T}-${S}-01`,
      `01-${T}-${S}-01-extra`,
      `00-${T}-${S}-01-extra`,
      `ff-${T}-${S}-01`,
      `00-${'0'.repeat(32)}-${S}-01`,
      `fe-${T}-${S}-ff-${'a'.repeat(16_000)}`,
      `01-${T}-${S}-01-\x1b[31m`,
      `01-${T}-${S}-01-a\tb`,
    ];
    for (const r of rows) expect(ourId(r), r.slice(0, 60)).toBe(sdkId(r));
  });

  it.each([
    ['LF', '\n'],
    ['CR', '\r'],
    ['U+2028', '\u2028'],
    ['U+2029', '\u2029'],
  ])(
    'a later version with a line terminator (%s) inside the tail is refused, like the SDK (the tail must be one line)',
    (_n, c) => {
      const h = `01-${T}-${S}-01-a${c}b`;
      expect(sdkId(h)).toBeNull();
      expect(ourId(h), JSON.stringify(h)).toBeNull();
    },
  );

  it('a long tail is linear (no catastrophic backtracking)', () => {
    const h = `01-${T}-${S}-01-${'-'.repeat(16_000)}x`;
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) parseTraceparent(h);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  // RESIDUAL OF F1 (N1): the SDK regex is /^\s?(...)(-.*)?\s?$/. "\s" includes U+00A0, which is a legal HTTP header byte (0xA0) and
  // which Node does NOT strip. So the SDK accepts it at either end and trace.ts refuses it. Function-level proof:
  it.fails(
    'N1 function level: a header with 0xA0 at either end is read the same by both parsers',
    () => {
      for (const h of [`00-${T}-${S}-01\xa0`, `\xa000-${T}-${S}-01`, `01-${T}-${S}-01-x\xa0`]) {
        expect(ourId(h), JSON.stringify(h)).toBe(sdkId(h));
      }
    },
  );

  it.fails('N1 differential including the 0xA0 edge: the generator finds the divergence', () => {
    fc.assert(
      fc.property(header(['', ' ', '\t', '\xa0']), (h) => {
        const delivered = nodeStrips(h);
        expect(ourId(delivered), JSON.stringify(h)).toBe(sdkId(delivered));
      }),
      { numRuns: 5000 },
    );
  });
});

/** Sends a raw request with the given header BYTES (latin-1) and returns the status line, headers and body. */
function rawGet(
  port: number,
  path: string,
  headerBytes: Buffer,
): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(
        Buffer.concat([
          Buffer.from(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n`),
          headerBytes,
          Buffer.from('\r\n'),
        ]),
      );
    });
    let buf = '';
    s.on('data', (d) => (buf += d.toString('latin1')));
    s.on('end', () => {
      const [head = '', ...rest] = buf.split('\r\n\r\n');
      resolve({
        status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1]),
        head,
        body: rest.join('\r\n\r\n'),
      });
    });
    s.on('error', reject);
    setTimeout(() => reject(new Error('timeout')), 5000).unref();
  });
}
const traceHeader = (head: string) => /^x-trace-id: (\S+)/im.exec(head)?.[1];
const nbspHeader = (cookie: string, value: string) =>
  Buffer.concat([
    Buffer.from(`Cookie: ${cookie}\r\ntraceparent: `),
    Buffer.from(value, 'latin1'),
    Buffer.from('\r\n'),
  ]);

describe('F1 residual (N1) over real HTTP: a trailing 0xA0 byte', () => {
  const rows: string[] = [];
  let h: Harness;
  beforeAll(() => {
    h = prepareHarness(`${new URL('../.telebuild/', import.meta.url).pathname}pass2`);
  }, 180_000);
  afterAll(() => h.cleanup());

  const withSdk = async () => {
    const sink = await ingest(h, true);
    const api = await startApi(h, {
      ...testEnv,
      RATE_LIMIT_OTHER_PER_MIN: '100000',
      TELEMETRY: 'azure',
      TELEMETRY_TRACES_PER_SECOND: '1000',
      APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=00000000-0000-4000-8000-0000000000aa;IngestionEndpoint=https://127.0.0.1:${sink.port}/`,
    });
    return { api, sink };
  };

  it.fails(
    'with telemetry on and off, the same header (ends in 0xA0) gives the same trace id',
    async () => {
      const cookie = cookieFor(world.users.authorAcme.id);
      const { api, sink } = await withSdk();
      const { app } = makeApp(db);
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>((r) => server.once('listening', () => r()));
      const offPort = (server.address() as AddressInfo).port;
      try {
        const out: string[] = [];
        for (const [name, value] of [
          ['valid', `00-${T}-${S}-01`],
          ['valid + 0xA0 at the end', `00-${T}-${S}-01\xa0`],
          ['valid + 0xA0 at the start', `\xa000-${T}-${S}-01`],
          ['version 01 tail + 0xA0', `01-${T}-${S}-01-x\xa0`],
        ] as const) {
          const on = await rawGet(api.port, '/api/tags', nbspHeader(cookie, value));
          const off = await rawGet(offPort, '/api/tags', nbspHeader(cookie, value));
          out.push(
            `${name.padEnd(28)} sent=${T.slice(0, 8)}…  telemetry-on X-Trace-Id=${traceHeader(on.head)?.slice(0, 8)}…  telemetry-off X-Trace-Id=${traceHeader(off.head)?.slice(0, 8)}…  (status on/off ${on.status}/${off.status})`,
          );
          rows.push(`${name}: on=${traceHeader(on.head)} off=${traceHeader(off.head)}`);
        }
        if (EV) {
          writeFileSync(
            `${EV}/N1-request-response.http`,
            `# Real sockets. Header bytes written as latin-1; the last byte of the traceparent value is 0xA0 where noted.\n# GET /api/tags, same Cookie (redacted), only traceparent differs. Built API under node with TELEMETRY=azure vs in-process app (off).\n# sent trace id begins ${T.slice(0, 8)}\n\n${out.join('\n')}\n\nraw:\n${rows.join('\n')}\n`,
          );
        }
        // the secure behaviour: same answer in both modes for every header
        for (const r of rows) {
          const m = /^(.*): on=(\S+) off=(\S+)$/.exec(r)!;
          expect(m[2], r).toBe(m[3]);
        }
      } finally {
        server.close();
        await api.stop();
        await sink.close();
        void logLines;
      }
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------------------------------------------------------
// F3: the probe limiter
// ---------------------------------------------------------------------------------------------------------------------------

const entries = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const PROBES = ['/api/health', '/api/health/live', '/api/health/ready'] as const;

describe('F3 (fixed): the probe limiter, tried from the side', () => {
  it('boundary: exactly N probes pass, the N+1st is refused, whichever probe path is used', async () => {
    const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '4' });
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await request(app).get(PROBES[i % 3]!)).status);
    expect(codes).toEqual([200, 200, 200, 200, 429, 429]);
  });

  it('the limit is 1 at minimum: 1 passes, the 2nd is refused (config accepts 1, rejects 0 and text)', async () => {
    const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '1' });
    expect((await request(app).get('/api/health/live')).status).toBe(200);
    expect((await request(app).get('/api/health/live')).status).toBe(429);
    for (const bad of ['0', '-1', 'many', '1.5'])
      expect(() => makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: bad }), bad).toThrow();
  });

  it('a refused probe is logged (warn) with the trace id, answers with X-Trace-Id, and the body is the generic one', async () => {
    const { app, lines } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '1' });
    await request(app).get('/api/health/live');
    const res = await request(app).get('/api/health/live').set('traceparent', `00-${T}-${S}-01`);
    expect(res.status).toBe(429);
    expect(res.headers['x-trace-id']).toBe(T);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['retry-after']).toBeUndefined();
    expect(Object.keys(res.headers).filter((k) => /ratelimit/i.test(k))).toEqual([]);
    expect(res.body).toEqual({
      error: { code: 'RATE_LIMITED', message: 'Too many requests, slow down' },
    });
    expect(res.text).not.toContain(T);
    const log = entries(lines);
    expect(log).toHaveLength(1); // the 200 probe is silent, the 429 is one line
    expect(log[0]).toMatchObject({ level: 40, traceId: T, msg: 'request completed' });
  });

  it('a look-alike path under /health shares the bucket without touching the database', async () => {
    const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '2' });
    expect((await request(app).get('/api/health/nothing')).status).toBe(404);
    expect((await request(app).get('/api/health/nothing2')).status).toBe(404);
    expect((await request(app).get('/api/health/live')).status).toBe(429); // used up by two 404s
    expect((await request(app).get('/api/healthx')).status).toBe(404); // not under /health: not counted
  });

  it('/api/metrics shares the bucket; the 429 comes before the token check, with or without a token configured', async () => {
    const token = 'qa-metrics-token-0123456789';
    const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '2', METRICS_TOKEN: token });
    expect((await request(app).get('/api/health/live')).status).toBe(200);
    expect(
      (await request(app).get('/api/metrics').set('Authorization', `Bearer ${token}`)).status,
    ).toBe(200);
    const legit = await request(app).get('/api/metrics').set('Authorization', `Bearer ${token}`);
    expect(legit.status).toBe(429); // a legitimate scrape behind a flood from the same address is refused
    const noToken = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '1' });
    await request(noToken.app).get('/api/metrics');
    const second = await request(noToken.app).get('/api/metrics');
    expect(second.status).toBe(429); // same answer whether or not METRICS_TOKEN is set: no oracle for "is metrics on"
    expect(second.body).toEqual(legit.body);
  });

  it('the limiter touches nothing else: other endpoints and other limits are unaffected by a probe flood', async () => {
    const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '1', RATE_LIMIT_OTHER_PER_MIN: '3' });
    for (let i = 0; i < 5; i++) await request(app).get('/api/health/live');
    const c = cookieFor(world.users.authorAcme.id);
    const codes: number[] = [];
    for (let i = 0; i < 4; i++)
      codes.push((await request(app).get('/api/tags').set('Cookie', c)).status);
    expect(codes).toEqual([200, 200, 200, 429]); // the user's own limit of 3 still counts from zero
    expect((await request(app).get('/api/questions').set('Cookie', c)).status).not.toBe(429);
  });

  it('unauthenticated, wrong-method and HEAD requests to a probe count too (HEAD is what some load balancers send)', async () => {
    const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '3' });
    expect((await request(app).head('/api/health/live')).status).toBe(200);
    expect((await request(app).post('/api/health/live')).status).toBeGreaterThanOrEqual(400); // refused by origin check or 404
    expect((await request(app).options('/api/health/live')).status).toBeLessThan(500);
    expect((await request(app).get('/api/health/live')).status).toBe(429);
  });

  describe('the key is the client address', () => {
    it("TRUST_PROXY=1: two clients behind one proxy have their own bucket; a client cannot touch its neighbour's", async () => {
      const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '2', TRUST_PROXY: '1' });
      const get = (ip: string) => request(app).get('/api/health/live').set('X-Forwarded-For', ip);
      for (let i = 0; i < 3; i++) await get('203.0.113.7');
      expect((await get('203.0.113.7')).status).toBe(429);
      expect((await get('203.0.113.8')).status).toBe(200);
      // a client-supplied first hop is ignored (only the last one, written by the trusted proxy, counts)
      expect((await get('203.0.113.7, 198.51.100.9')).status).toBe(200);
    });

    it('TRUST_PROXY=0 (default): X-Forwarded-For is ignored, so every client behind a proxy shares ONE bucket (F4 mechanism)', async () => {
      const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '3' });
      for (let i = 0; i < 3; i++)
        await request(app).get('/api/health/live').set('X-Forwarded-For', `203.0.113.${i}`);
      const prober = await request(app).get('/api/health/ready'); // "the platform", a different source address
      expect(prober.status).toBe(429);
    });

    it('documented limitation: TRUST_PROXY=1 with the API reachable directly lets X-Forwarded-For: 127.0.0.1 use up the container healthcheck bucket (R2 class, not new)', async () => {
      const { app } = makeApp(db, { RATE_LIMIT_PROBE_PER_MIN: '3', TRUST_PROXY: '1' });
      // the compose healthcheck is `fetch('http://localhost:4000/api/health')`: no X-Forwarded-For, so its key is the socket address
      const first = await request(app).get('/api/health');
      expect(first.status).toBe(200);
      for (let i = 0; i < 5; i++)
        await request(app).get('/api/health/live').set('X-Forwarded-For', '127.0.0.1');
      const hc = await request(app).get('/api/health');
      // Only reproducible when the API port is exposed without the proxy: compose binds it to 127.0.0.1 (see report, F4).
      expect(hc.status).toBe(429);
    });
  });

  it.fails(
    'the refused probe is counted in rate_limited_total under route="unmatched" (hidden among 404s)',
    async () => {
      const token = 'qa-metrics-token-0123456789';
      const { app: app2 } = makeApp(db, {
        RATE_LIMIT_PROBE_PER_MIN: '1',
        METRICS_TOKEN: token,
        TRUST_PROXY: '1',
      });
      const xff = (ip: string) => ['X-Forwarded-For', ip] as const;
      await request(app2)
        .get('/api/health/live')
        .set(...xff('10.0.0.1'));
      await request(app2)
        .get('/api/health/live')
        .set(...xff('10.0.0.1'));
      const m = await request(app2)
        .get('/api/metrics')
        .set(...xff('10.0.0.2'))
        .set('Authorization', `Bearer ${token}`);
      expect(m.status).toBe(200);
      const line = m.text.split('\n').find((l) => l.startsWith('rate_limited_total'));
      expect(line).toBeDefined();
      if (EV)
        writeFileSync(
          `${EV}/F5-metrics-label.txt`,
          `${m.text
            .split('\n')
            .filter((l) => /^(rate_limited_total|http_requests_total\{[^}]*health)/.test(l))
            .join('\n')}\n`,
        );
      // the secure behaviour: a refused probe is attributable to the probe route, not "unmatched"
      expect(line).toMatch(/route="\/api\/health/);
    },
  );
});

describe('F3 numbering: the probe limiter is created last, so the others keep their rl:N prefixes in a shared store', () => {
  const recording = () => {
    const prefixes: string[] = [];
    const hits = new Map<string, number>();
    const factory = (prefix: string): Store => {
      prefixes.push(prefix);
      return {
        prefix,
        async increment() {
          hits.set(prefix, (hits.get(prefix) ?? 0) + 1);
          return { totalHits: hits.get(prefix)!, resetTime: new Date(Date.now() + 60_000) };
        },
        async decrement() {},
        async resetKey() {},
      };
    };
    return { prefixes, hits, factory };
  };

  // T-41: the probe limiter counts in memory (a probe must not wait on Redis). It still takes the LAST number, unused, so adding or
  // removing it never renumbers the others (a rolling deploy would split their counters).
  it('prefixes are rl:0..rl:n-1 with no gap, and a probe hit never reaches the shared store', async () => {
    const rec = recording();
    useRateLimitStore(rec.factory);
    try {
      const { app } = makeApp(db);
      expect(rec.prefixes).toEqual(rec.prefixes.map((_, i) => `rl:${i}:`));
      await request(app).get('/api/health/live');
      expect([...rec.hits.keys()]).toEqual([]);
    } finally {
      useRateLimitStore(undefined);
    }
  });

  it('a user-limited endpoint still lands on the same prefix it had before (tags = the shared "other" limiter)', async () => {
    const rec = recording();
    useRateLimitStore(rec.factory);
    try {
      const { app } = makeApp(db);
      await request(app).get('/api/tags').set('Cookie', cookieFor(world.users.authorAcme.id));
      const k = [...rec.hits.keys()];
      expect(k).toHaveLength(1);
      expect(Number(/rl:(\d+):/.exec(k[0]!)![1])).toBeLessThan(rec.prefixes.length);
    } finally {
      useRateLimitStore(undefined);
    }
  });
});

describe('F3 liveness and the shared store', () => {
  // Was `it.fails` (a defect the QA pass reported: liveness waited on Redis). Fixed in T-41: the probe limiter counts in memory.
  it('with a store that never answers, /api/health/live still answers at once (liveness does not depend on the rate-limit store)', async () => {
    // A real ioredis client (the production factory, commandTimeout 1000 ms) against a TCP server that accepts and never replies:
    // the way a hung Redis looks to the API.
    const sink = net.createServer((s) => s.on('data', () => {}));
    await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r));
    const port = (sink.address() as AddressInfo).port;
    const { client, factory } = redisStoreFactory(`redis://127.0.0.1:${port}`);
    useRateLimitStore(factory);
    try {
      const { app } = makeApp(db);
      const t0 = performance.now();
      const res = await request(app).get('/api/health/live');
      const ms = Math.round(performance.now() - t0);
      if (EV)
        writeFileSync(
          `${EV}/F4-live-with-hung-store.txt`,
          `GET /api/health/live against an app whose rate-limit store (real ioredis, commandTimeout 1000 ms) points at a TCP server that never replies\nstatus ${res.status} after ${ms} ms\n`,
        );
      expect(res.status).toBe(200); // it does fail open...
      // ...but only after the store gives up. The secure behaviour: liveness answers at once, whatever the store does.
      expect(ms).toBeLessThan(300);
    } finally {
      useRateLimitStore(undefined);
      client.disconnect();
      sink.close();
    }
  }, 20_000);
});
