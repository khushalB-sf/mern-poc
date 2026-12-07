/**
 * T-39 QA: the trace id's rules when TELEMETRY=azure. With telemetry on, traceContext reads the id from the span the HTTP
 * instrumentation made, so the OpenTelemetry propagator (not trace.ts) decides what a header is worth. trace.ts applies the same
 * rule when it is off (QA finding F1, fixed). This runs the BUILT api under plain node with the SDK on, sends the same
 * headers, and compares what comes back with what the telemetry-off parser would have accepted.
 */
import { writeFileSync } from 'node:fs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWorld, cookieFor, makeApp, makeDb, resetDb, testEnv, type World } from './helpers.js';
import { ingest, logLines, prepareHarness, startApi, type Harness } from './telemetry.harness.js';

const db = makeDb();
let world: World;
let h: Harness;
beforeAll(async () => {
  h = prepareHarness(`${new URL('../.telebuild/', import.meta.url).pathname}parity`);
  await resetDb(db);
  world = await buildWorld(db);
}, 180_000);
afterAll(async () => {
  h.cleanup();
  await db.$disconnect();
});

const T = '2af7651916cd43dd8448eb211c80319c';
const S = 'd7ad6b7169203331';
const HEADERS: [string, string][] = [
  ['valid', `00-${T}-${S}-01`],
  ['upper-case hex', `00-${T.toUpperCase()}-${S}-01`],
  ['version 01 with an extra field', `01-${T}-${S}-01-extra`],
  ['version 01, no extra field', `01-${T}-${S}-01`],
  ['version 00 with an extra field', `00-${T}-${S}-01-extra`],
  ['version ff', `ff-${T}-${S}-01`],
  ['all-zero trace id', `00-${'0'.repeat(32)}-${S}-01`],
  ['a tab after the flags', `00-${T}-${S}-01\tinjected`],
  ['text', 'not-a-header'],
];

const EVIDENCE = process.env.QA_EVIDENCE_DIR; // set by the QA run to save the real request/response (secrets replaced)
const redact = (v: string) =>
  v.replace(/qb_[a-z_]*=[^;\s]+/gi, '<redacted>').replace(/eyJ[\w.-]+/g, '<redacted>');
const dump = (
  title: string,
  sent: Record<string, string>,
  res: Response | request.Response,
  body: string,
) => {
  const status = 'status' in res && typeof res.status === 'number' ? res.status : 0;
  const rh =
    res instanceof Response ? Object.fromEntries(res.headers) : (res as request.Response).headers;
  const reqLines = Object.entries(sent).map(([k, v]) => `${k}: ${v}`);
  const resLines = Object.entries(rh).map(([k, v]) => `${k}: ${v}`);
  return redact(
    `### ${title}\nGET /api/tags HTTP/1.1\n${reqLines.join('\n')}\n\nHTTP/1.1 ${status}\n${resLines.join('\n')}\n\n${body}\n`,
  );
};

type Row = {
  name: string;
  header: string;
  off: string | null;
  on: string;
  logged: string | undefined;
};
const rows: Row[] = [];
const transcripts: string[] = [];

describe('TELEMETRY=azure: the id is a clean 32 hex characters, and the rules match the off path', () => {
  beforeAll(async () => {
    const sink = await ingest(h, true);
    const api = await startApi(h, {
      ...testEnv,
      RATE_LIMIT_OTHER_PER_MIN: '100000',
      TELEMETRY: 'azure',
      TELEMETRY_TRACES_PER_SECOND: '1000',
      APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=00000000-0000-4000-8000-0000000000aa;IngestionEndpoint=https://127.0.0.1:${sink.port}/`,
    });
    const { app } = makeApp(db, { RATE_LIMIT_OTHER_PER_MIN: '100000' });
    for (const [name, header] of HEADERS) {
      const sent = { cookie: cookieFor(world.users.authorAcme.id), traceparent: header };
      const res = await fetch(`http://127.0.0.1:${api.port}/api/tags`, { headers: sent });
      const on = res.headers.get('x-trace-id')!;
      const body = await res.text();
      const offRes = await request(app).get('/api/tags').set(sent);
      rows.push({
        name,
        header,
        off: offRes.headers['x-trace-id'] as string,
        on,
        logged: undefined,
      });
      if (name === 'version 01 with an extra field') {
        transcripts.push(dump('TELEMETRY=azure (built API under node)', sent, res, body));
        transcripts.push(
          dump('TELEMETRY=off (in-process app)', sent, offRes, JSON.stringify(offRes.body)),
        );
      }
    }
    await api.stop();
    await sink.close();
    const completed = logLines(api.out()).filter((l) => l.msg === 'request completed');
    rows.forEach((r, i) => (r.logged = completed[i]?.traceId));
    if (EVIDENCE) writeFileSync(`${EVIDENCE}/F1-request-response.http`, transcripts.join('\n'));
  }, 180_000);

  it('invariant: whatever the header, the id is 32 lowercase hex characters and is the one on the log line', () => {
    for (const r of rows) {
      expect(r.on, r.name).toMatch(/^[0-9a-f]{32}$/);
      expect(r.logged, r.name).toBe(r.on);
    }
  });

  // QA finding F1 (fixed): with telemetry on the SDK's propagator is the gate; trace.ts now applies the same rule when it is off.
  it('parity: a header the off path would replace is also replaced when telemetry is on', () => {
    for (const r of rows) {
      const offKeptIt = r.off === r.header.split('-')[1];
      const onKeptIt = r.on === r.header.split('-')[1];
      expect(
        onKeptIt,
        `${r.name}: off kept the sent id = ${offKeptIt}, on kept it = ${onKeptIt}`,
      ).toBe(offKeptIt);
    }
  });
});
