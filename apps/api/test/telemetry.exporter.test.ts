/**
 * T-39 subtask 3, the real thing: the BUILT api under plain `node`, with TELEMETRY on, exporting to a fake Application Insights
 * ingestion endpoint on this machine. In-process tests cannot show this: the instrumentation patches `http` and `pg` as they are
 * first imported, the SDK registers itself globally once, and vitest loads modules through its own pipeline.
 *
 * What is proved: (1) the browser's trace id is the backend's operation id AND the id on the log line; (2) the database query is a
 * child of the request (Prisma -> pg is instrumented); (3) no search text, email or password is in anything that was exported;
 * (4) the caller's sampled flag neither inflates nor suppresses what we keep: our own rate limit decides; (5) TELEMETRY off sends nothing; (6) an exporter that cannot
 * be reached cannot stop the API from exiting cleanly. What is NOT proved: that Azure accepts the payload (no workspace).
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWorld, cookieFor, makeDb, resetDb, testEnv, type World } from './helpers.js';

const API = resolve(import.meta.dirname, '..');
const BUILD = join(API, '.telebuild');
const KEY = '00000000-0000-4000-8000-0000000000aa';
const db = makeDb();
let world: World;
let scratch: string;
let ca: string;
let certs: { key: Buffer; cert: Buffer };

beforeAll(async () => {
  // The code as production runs it: compiled to JS, not run through a TypeScript loader.
  execFileSync(
    process.execPath,
    [
      resolve(API, '../../node_modules/typescript/bin/tsc'),
      '-p',
      'tsconfig.build.json',
      '--outDir',
      BUILD,
    ],
    { cwd: API, stdio: 'pipe' },
  );
  scratch = mkdtempSync(join(tmpdir(), 'qb-tele-'));
  ca = join(scratch, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(scratch, 'key.pem'),
      '-out',
      ca,
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { stdio: 'pipe' },
  );
  certs = { key: readFileSync(join(scratch, 'key.pem')), cert: readFileSync(ca) };
  await resetDb(db);
  world = await buildWorld(db);
}, 180_000);
afterAll(async () => {
  rmSync(BUILD, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
  await db.$disconnect();
});

/** The part of an Application Insights envelope this test reads. */
interface Item {
  tags: Record<string, string>;
  data?: {
    baseType?: string;
    baseData: {
      name: string;
      url?: string;
      type?: string;
      id?: string;
      properties?: Record<string, string>;
    };
  };
}
type Captured = { raw: string; items: Item[] };
/** A fake ingestion endpoint. `tls: false` is the wrong protocol on purpose (the exporter always speaks TLS). */
async function ingest(tls: boolean) {
  const bodies: string[] = [];
  const handler: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = gunzipSync(body);
      bodies.push(body.toString());
      res
        .setHeader('content-type', 'application/json')
        .end(JSON.stringify({ itemsReceived: 0, itemsAccepted: 0, errors: [] }));
    });
  };
  const server = tls ? https.createServer(certs, handler) : http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    captured: (): Captured => ({
      raw: bodies.join('\n'),
      items: bodies.flatMap((b) =>
        b
          .trim()
          .split('\n')
          .flatMap((l) => {
            try {
              return JSON.parse(l) as Item[];
            } catch {
              return [];
            }
          }),
      ),
    }),
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

interface Api {
  port: number;
  out: () => string;
  stop: () => Promise<number | null>;
  alive: () => boolean;
}
async function startApi(env: Record<string, string>): Promise<Api> {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  let out = '';
  const child: ChildProcess = spawn(process.execPath, [join(BUILD, 'server.js')], {
    cwd: API,
    env: {
      ...process.env,
      ...testEnv,
      PORT: String(port),
      RATE_LIMIT_API_PER_MIN: '100000',
      RATE_LIMIT_OTHER_PER_MIN: '100000',
      NODE_EXTRA_CA_CERTS: ca,
      ...env,
    },
  });
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  let exited: number | null | undefined;
  child.on('exit', (code) => (exited = code));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    port,
    out: () => out,
    alive: () => exited === undefined,
    stop: async () => {
      child.kill('SIGTERM');
      for (let i = 0; i < 200 && exited === undefined; i++)
        await new Promise((r) => setTimeout(r, 100));
      if (exited === undefined) child.kill('SIGKILL');
      return exited ?? null;
    },
  };
}

const logLines = (out: string) =>
  out
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as { msg?: string; traceId?: string });
const tid = () =>
  Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16))
    .join('')
    .replace(/^0+$/, '1'.repeat(32));
const sid = () =>
  Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const call = (api: Api, path: string, init: RequestInit & { traceparent?: string } = {}) => {
  const { traceparent, ...rest } = init;
  return fetch(`http://127.0.0.1:${api.port}${path}`, {
    ...rest,
    headers: {
      cookie: cookieFor(world.users.authorAcme.id),
      ...(traceparent ? { traceparent } : {}),
      ...(rest.headers as Record<string, string>),
    },
  });
};
const AZURE = (port: number) => ({
  TELEMETRY: 'azure',
  TELEMETRY_TRACES_PER_SECOND: '1000',
  APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=${KEY};IngestionEndpoint=https://127.0.0.1:${port}/`,
});
const CANARY = {
  search: 'CANARY-SEARCH-TERM-9f3a',
  email: 'canary.person@example.test',
  password: 'Canary-Passw0rd-Xk29!',
};

describe('TELEMETRY=azure, against a fake ingestion endpoint', () => {
  it('the browser trace id is the log line id AND the backend operation id; the database query is its child; no canary is exported', async () => {
    const sink = await ingest(true);
    const api = await startApi(AZURE(sink.port));
    const trace = tid();
    const browserSpan = sid();
    expect(
      (
        await call(api, `/api/questions?q=${CANARY.search}`, {
          traceparent: `00-${trace}-${browserSpan}-01`,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(api, '/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: CANARY.email, password: CANARY.password }),
        })
      ).status,
    ).toBe(401);
    // The caller's own "sampled" flag does not decide: this one says 00 (not sampled) and, being under our rate limit, is kept.
    // A request with no header gets an id from the SDK.
    const unsampled = tid();
    await call(api, '/api/questions', { traceparent: `00-${unsampled}-${sid()}-00` });
    const bare = await call(api, '/api/questions');
    const bareId = bare.headers.get('x-trace-id')!;
    expect(await api.stop()).toBe(0);
    const out = api.out();
    const { items, raw } = sink.captured();
    await sink.close();

    const requests = items.filter((i) => i.data?.baseType === 'RequestData');
    const mine = requests.find((r) => r.tags['ai.operation.id'] === trace)!;
    expect(mine, 'the browser trace id is the operation id').toBeTruthy();
    expect(mine.tags['ai.operation.parentId']).toBe(browserSpan); // the browser's span is the parent
    expect(mine.data!.baseData.name).toBe('GET /api/questions'); // the route pattern, not just "GET"
    expect(mine.data!.baseData.url).not.toContain('CANARY');

    const deps = items.filter(
      (i) => i.data?.baseType === 'RemoteDependencyData' && i.tags['ai.operation.id'] === trace,
    );
    expect(
      deps.some(
        (d) => d.data!.baseData.type === 'postgresql' && /query/.test(d.data!.baseData.name),
      ),
      'a pg query is part of the same trace',
    ).toBe(true);

    // The custom span is in the same trace, carries counts (never the text), and the database statements are ITS children.
    const search = items.find(
      (i) => i.data?.baseData.name === 'questions.search' && i.tags['ai.operation.id'] === trace,
    );
    expect(search, 'the questions.search span is in the browser trace').toBeTruthy();
    expect(search!.data!.baseData.properties).toMatchObject({
      'qb.search.has_keyword': 'true',
      'qb.search.keyword_length': String(CANARY.search.length),
    });
    const underSearch = deps.filter(
      (d) =>
        d.data!.baseData.type === 'postgresql' &&
        d.tags['ai.operation.parentId'] === search!.data!.baseData.id,
    );
    expect(
      underSearch.length,
      'the search statements are children of the search span',
    ).toBeGreaterThan(0);

    // The id on the log line is the id the backend has: one search finds both.
    const logged = logLines(out).find((l) => l.msg === 'request completed' && l.traceId === trace);
    expect(logged, 'the request log line carries the browser trace id').toBeTruthy();
    expect(
      requests.some((r) => r.tags['ai.operation.id'] === bareId),
      'with no header, the log id is the SDK-made operation id',
    ).toBe(true);

    expect(
      requests.some((r) => r.tags['ai.operation.id'] === unsampled),
      'the caller flag does not suppress',
    ).toBe(true);

    for (const [name, secret] of Object.entries(CANARY)) {
      expect(raw, `${name} must not be in anything exported`).not.toContain(secret);
    }
    // The access log has always recorded the request URL (so a search term is in it: a separate, older decision, pinned in
    // logging.test.ts). Telemetry is stricter because it leaves our boundary. What must never reach a log: credentials.
    expect(out).not.toContain(CANARY.email);
    expect(out).not.toContain(CANARY.password);
    expect(out).not.toContain(KEY); // nor the instrumentation key
    expect(out).toContain('telemetry started');
  }, 60_000);

  it('sampling is OUR rate limit: 60 requests that all claim "sampled" export a handful, not 60', async () => {
    const sink = await ingest(true);
    const api = await startApi({ ...AZURE(sink.port), TELEMETRY_TRACES_PER_SECOND: '10' });
    // Concurrent, so the whole burst lands inside a fraction of a second: a slow loop would let the limit refill and make the count timing-dependent.
    await Promise.all(
      Array.from({ length: 60 }, () =>
        call(api, '/api/tags', { traceparent: `00-${tid()}-${sid()}-01` }),
      ),
    );
    await call(api, '/api/tags', { traceparent: `00-${tid()}-${sid()}-01` });
    await api.stop();
    const sent = sink.captured().items.filter((i) => i.data?.baseType === 'RequestData').length;
    await sink.close();
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(25); // 10 a second plus the burst the limiter allows; not 60
  }, 60_000);

  it('an exporter that cannot be talked to cannot stop the API from exiting cleanly (the spike crashed here)', async () => {
    const wrongProtocol = await ingest(false); // the exporter speaks TLS to a plain-http server: a handshake error at flush
    const api = await startApi(AZURE(wrongProtocol.port));
    await call(api, '/api/questions', { traceparent: `00-${tid()}-${sid()}-01` });
    expect(api.alive()).toBe(true);
    expect(await api.stop()).toBe(0);
    await wrongProtocol.close();
  }, 60_000);
});

describe('TELEMETRY off (the default)', () => {
  it('sends nothing, starts nothing, and the ids still work', async () => {
    const sink = await ingest(true);
    // An endpoint is configured but the flag is off: if anything connected, the sink would see it.
    const api = await startApi({
      APPLICATIONINSIGHTS_CONNECTION_STRING: AZURE(sink.port).APPLICATIONINSIGHTS_CONNECTION_STRING,
    });
    const trace = tid();
    const res = await call(api, '/api/questions', { traceparent: `00-${trace}-${sid()}-01` });
    expect(res.headers.get('x-trace-id')).toBe(trace);
    expect(await api.stop()).toBe(0);
    expect(sink.captured().raw).toBe('');
    await sink.close();
    expect(api.out()).not.toContain('telemetry started');
    expect(
      logLines(api.out()).find((l) => l.msg === 'request completed' && l.traceId === trace),
    ).toBeTruthy();
  }, 60_000);
});
