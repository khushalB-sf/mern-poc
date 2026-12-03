/**
 * Makes the data for the telemetry exercise (docs/telemetry-exercise.md): a scripted workload against the BUILT api, under plain
 * node, with TELEMETRY=azure pointing at a fake ingestion endpoint on this machine, over a 100,000-row table.
 *
 * What is slow is read off the capture, not announced: the exercise is to find it from the telemetry alone, by aggregating
 * instead of guessing. (The script only decides the workload: ordinary reads with rare keywords, and six searches for a word that
 * matches a fifth of the table.)
 *
 *   DATABASE_URL=postgres://…@host/anydb npm run telemetry-exercise -w @qb/api
 *
 * Scratch only: it creates the database `qb_teleex_<time>` (100,000 questions) on the server DATABASE_URL names, builds the API into
 * apps/api/.telebuild, and drops both at the end. It writes docs/telemetry/exercise-spans.csv and exercise-meta.json.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from 'dotenv';
import pg from 'pg';
import { signAccess } from '../src/modules/auth/tokens.js';
import {
  ingest,
  prepareHarness,
  sid,
  startApi,
  tid,
  type Item,
} from '../test/telemetry.harness.js';

config({ path: resolve(import.meta.dirname, '../../../.env'), quiet: true });
const API = resolve(import.meta.dirname, '..');
const OUT = resolve(API, '../../docs/telemetry');
const server = process.env.DATABASE_URL;
if (!server)
  throw new Error(
    'DATABASE_URL is required (it names the server; the script uses its own database)',
  );
const DB = `qb_teleex_${Date.now()}`;
if (!DB.startsWith('qb_teleex_')) throw new Error('refusing: not a scratch name');
const urlFor = (name: string) => {
  const u = new URL(server);
  u.pathname = `/${name}`;
  return u.toString();
};
const SECRET_A = 'a'.repeat(32);
const SECRET_R = 'b'.repeat(32);

/** "00:00:00.0437771" (Application Insights duration) to milliseconds. */
function ms(duration: string | undefined): number {
  const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(duration ?? '');
  if (!m) return 0;
  return (
    Math.round(
      ((Number(m[1] ?? 0) * 24 + Number(m[2])) * 3600 + Number(m[3]) * 60 + Number(m[4])) *
        1000 *
        100,
    ) / 100
  );
}
const csvCell = (v: unknown) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

async function main() {
  const admin = new pg.Client({ connectionString: urlFor('postgres') });
  await admin.connect();
  const h = prepareHarness();
  const sink = await ingest(h, true);
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  try {
    await admin.query(`CREATE DATABASE ${DB}`);
    execFileSync(
      process.execPath,
      [resolve(API, '../../node_modules/prisma/build/index.js'), 'migrate', 'deploy'],
      {
        cwd: API,
        env: { ...process.env, DATABASE_URL: urlFor(DB) },
        stdio: 'pipe',
      },
    );
    const db = new pg.Client({ connectionString: urlFor(DB) });
    await db.connect();
    await db.query(`
      -- Departments exist: with none, the planner expects ONE row from the empty table and chooses a full scan plus a sort for every
      -- list page (256 ms instead of 0.2 ms): a mistake in the first version of this data, found by reading the telemetry.
      INSERT INTO department (id, name) SELECT gen_random_uuid(), 'Dept ' || g FROM generate_series(1, 5) g;
      INSERT INTO app_user (id, email, name, password_hash, role) VALUES
        ('20000000-0000-4000-8000-000000000001', 'admin@exercise.test', 'Admin', 'x', 'ADMIN');
      INSERT INTO refresh_token (id, user_id, family_id, token_hash, expires_at)
        VALUES (gen_random_uuid(), '20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'x', now() + interval '1 day');
      INSERT INTO question (id, text, answer_notes, author_id, status, created_at, updated_at)
        SELECT gen_random_uuid(), 'Exercise question number ' || g || ' about ' || (CASE WHEN g % 5 = 0 THEN 'transactions' ELSE 'topic' || (g % 250) END),
               '', '20000000-0000-4000-8000-000000000001', 'APPROVED', now() - (g || ' minutes')::interval, now()
        FROM generate_series(1, 100000) g;
      ANALYZE;`);
    const ids = (
      await db.query<{ id: string }>('SELECT id FROM question ORDER BY created_at DESC LIMIT 200')
    ).rows.map((r) => r.id);
    await db.end();

    api = await startApi(h, {
      NODE_ENV: 'test',
      DATABASE_URL: urlFor(DB),
      JWT_ACCESS_SECRET: SECRET_A,
      JWT_REFRESH_SECRET: SECRET_R,
      RATE_LIMIT_API_PER_MIN: '100000',
      RATE_LIMIT_OTHER_PER_MIN: '100000',
      TELEMETRY: 'azure',
      TELEMETRY_TRACES_PER_SECOND: '1000',
      APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=00000000-0000-4000-8000-0000000000cc;IngestionEndpoint=https://127.0.0.1:${sink.port}/`,
    });
    const cookie = `access_token=${signAccess(SECRET_A, '20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001')}`;

    // The workload: ordinary reads in a fixed order (their keywords are rare: about 320 rows each), and six searches for
    // "transactions", which matches 20,000 rows.
    const normal = (i: number) =>
      [
        '/api/questions?limit=20',
        '/api/questions?q=topic17&limit=20',
        `/api/questions/${ids[i % ids.length]}`,
        '/api/questions?q=topic101&limit=20',
        '/api/departments',
        '/api/questions?limit=20&offset=40',
        '/api/questions?q=topic233&limit=20',
        '/api/tags',
      ][i % 8]!;
    const SLOW_AT = new Set([17, 41, 63, 88, 101, 117]);
    const slowPath = () => '/api/questions?q=transactions&limit=20';
    let reported = '';
    const sent: { i: number; trace: string }[] = [];
    for (let i = 0; i < 126; i++) {
      const slow = SLOW_AT.has(i);
      const trace = tid();
      sent.push({ i, trace });
      if (i === 63) reported = trace; // a broad search: the request a "user" quotes in the exercise
      const res = await fetch(`http://127.0.0.1:${api.port}${slow ? slowPath() : normal(i)}`, {
        headers: { cookie, traceparent: `00-${trace}-${sid()}-01` },
      });
      if (!res.ok) throw new Error(`request ${i} failed: ${res.status}`);
    }
    await new Promise((r) => setTimeout(r, 1000)); // let the last response close, so its span has ended before the flush
    if ((await api.stop()) !== 0) throw new Error('the api did not exit cleanly');
    api = undefined;

    const { items } = sink.captured();
    // Integrity: every request we sent must be in what was exported, or the file would have a silent hole.
    const exported = new Set(
      items
        .filter((it) => it.data?.baseType === 'RequestData')
        .map((it) => it.tags['ai.operation.id']),
    );
    const missing = sent.filter((x) => !exported.has(x.trace)).map((x) => x.i);
    if (missing.length > 0)
      throw new Error(`requests missing from the capture: ${missing.join(', ')}`);
    const rows = items.flatMap((it: Item) => {
      const type = it.data?.baseType;
      const b = it.data?.baseData;
      if (!b || (type !== 'RequestData' && type !== 'RemoteDependencyData')) return [];
      return [
        {
          time: it.time ?? '',
          itemType: type === 'RequestData' ? 'request' : 'dependency',
          name: b.name,
          operation_Id: it.tags['ai.operation.id'] ?? '',
          id: b.id ?? '',
          operation_ParentId: it.tags['ai.operation.parentId'] ?? '',
          duration_ms: ms(b.duration),
          success: String(b.success),
          resultCode: (b.responseCode ?? b.resultCode ?? '') as string,
          type: b.type ?? '',
          target: b.target ?? '',
          data: (b.data ?? '').replace(/\s+/g, ' ').slice(0, 100), // the SQL text, shortened
          customDimensions: JSON.stringify(b.properties ?? {}),
        },
      ];
    });
    rows.sort((a, b) => a.time.localeCompare(b.time));
    const header = Object.keys(rows[0]!);
    mkdirSync(OUT, { recursive: true });
    writeFileSync(
      resolve(OUT, 'exercise-spans.csv'),
      [
        header.join(','),
        ...rows.map((r) => header.map((k) => csvCell(r[k as keyof typeof r])).join(',')),
      ].join('\n') + '\n',
    );
    writeFileSync(
      resolve(OUT, 'exercise-meta.json'),
      JSON.stringify(
        {
          reportedTraceId: reported,
          requests: 126,
          broadSearches: SLOW_AT.size,
          rows: rows.length,
        },
        null,
        2,
      ) + '\n',
    );
    console.log(`wrote ${rows.length} rows; the trace id the "user" quotes: ${reported}`);
  } finally {
    await api?.stop();
    await sink.close();
    h.cleanup();
    await admin
      .query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
      .catch((e) => console.error('cleanup:', e));
    await admin.end();
  }
}

await main();
