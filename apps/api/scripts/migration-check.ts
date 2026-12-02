/**
 * Applies the BASE branch's migrations to an empty scratch database, loads a few rows (prisma/ci-fixture.sql), then applies
 * THIS branch's migrations on top. It is the test an empty-database migration run cannot be: a migration that adds a
 * NOT NULL column with no default is fine on nothing and fatal on rows.
 *
 *   BASE_REF=origin/dev npm run migration-check -w @qb/api
 *
 * Needs DATABASE_URL (any database on the server; it is only used to create and drop the scratch database
 * `qb_migcheck_<n>`, never touched otherwise). Needs git history for BASE_REF. See docs/runbook-migrations.md.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { config } from 'dotenv';
import pg from 'pg';

config({ path: resolve(import.meta.dirname, '../../../.env'), quiet: true });

const API = resolve(import.meta.dirname, '..');
const REPO = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  cwd: API,
  encoding: 'utf8',
}).trim();
const BASE = process.env.BASE_REF ?? 'origin/dev';
const PRISMA = resolve(REPO, 'node_modules/prisma/build/index.js');
const FIXTURE = 'apps/api/prisma/ci-fixture.sql';
const BASE_DIR = join(API, '.migcheck-base'); // inside apps/api so `prisma/config` resolves from node_modules

const server = process.env.DATABASE_URL;
if (!server)
  throw new Error(
    'DATABASE_URL is required (it names the server; the check uses its own scratch database)',
  );
const scratchName = `qb_migcheck_${Date.now()}`;
if (!scratchName.includes('_migcheck'))
  throw new Error('refusing to run against a database that is not a scratch one');
const scratchUrl = (() => {
  const u = new URL(server);
  u.pathname = `/${scratchName}`;
  return u.toString();
})();

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const log = (m: string) => console.log(`[migration-check] ${m}`);
const prisma = (args: string[]) =>
  execFileSync(process.execPath, [PRISMA, ...args], {
    cwd: API,
    env: { ...process.env, DATABASE_URL: scratchUrl },
    stdio: 'pipe',
    encoding: 'utf8',
  });

async function counts(client: pg.Client) {
  const { rows } = await client.query<{ t: string; n: number }>(`
    SELECT table_name AS t,
           (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text::int AS n
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'
    ORDER BY 1`);
  return Object.fromEntries(rows.map((r) => [r.t, r.n]));
}

async function main() {
  git('rev-parse', '--verify', `${BASE}^{commit}`); // fails loudly if the base ref has no history here
  const admin = new pg.Client({ connectionString: new URL('/postgres', scratchUrl).toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${scratchName}`);
  log(`scratch database ${scratchName}; base = ${BASE}`);
  let db: pg.Client | undefined;
  try {
    // 1. The base branch's schema and migrations, exactly as they were.
    rmSync(BASE_DIR, { recursive: true, force: true });
    mkdirSync(join(BASE_DIR, 'prisma'), { recursive: true });
    writeFileSync(
      join(BASE_DIR, 'prisma/schema.prisma'),
      git('show', `${BASE}:apps/api/prisma/schema.prisma`),
    );
    const tmp = mkdtempSync(join(tmpdir(), 'migcheck-'));
    // Two plain commands, no shell: BASE_REF comes from the environment and must never be spliced into a command line.
    const tar = execFileSync(
      'git',
      ['archive', '--format=tar', BASE, 'apps/api/prisma/migrations'],
      {
        cwd: REPO,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    execFileSync('tar', ['-x', '-C', tmp], { input: tar });
    renameSync(join(tmp, 'apps/api/prisma/migrations'), join(BASE_DIR, 'prisma/migrations'));
    rmSync(tmp, { recursive: true, force: true });
    writeFileSync(
      join(BASE_DIR, 'prisma.config.ts'),
      `import { defineConfig, env } from 'prisma/config';\nexport default defineConfig({ schema: 'prisma/schema.prisma', migrations: { path: 'prisma/migrations' }, datasource: { url: env('DATABASE_URL') } });\n`,
    );
    prisma(['migrate', 'deploy', '--config', join(BASE_DIR, 'prisma.config.ts')]);
    log('base migrations applied');

    // 2. Rows, from the base branch's copy of the fixture when it has one (it was written for that schema).
    let fixture: string;
    try {
      fixture = git('show', `${BASE}:${FIXTURE}`);
    } catch {
      log("base has no fixture yet: using this branch's copy");
      fixture = readFileSync(join(REPO, FIXTURE), 'utf8');
    }
    db = new pg.Client({ connectionString: scratchUrl });
    db.on('error', () => {}); // dropping the database at the end closes this connection
    await db.connect();
    await db.query(fixture);
    const before = await counts(db);
    log(`fixture loaded: ${JSON.stringify(before)}`);

    // 3. This branch's migrations on top of a database that has data.
    const out = prisma(['migrate', 'deploy']);
    const applied = [...out.matchAll(/(\d{14}_[\w-]+)\/?\s*$/gm)].map((m) => m[1]);
    log(
      applied.length
        ? `applied on top of the data: ${applied.join(', ')}`
        : 'this branch adds no migration',
    );
    const after = await counts(db);
    log(`after: ${JSON.stringify(after)}`);
    // Table names can change in a migration, so rows are compared by total, not by table: nothing may be lost.
    const total = (c: Record<string, number>) => Object.values(c).reduce((a, b) => a + b, 0);
    if (total(after) < total(before))
      throw new Error(`rows were lost: ${total(before)} before, ${total(after)} after`);
    log('OK: the branch migrates a populated database of the base schema');
  } finally {
    await db?.end().catch(() => {}); // before the DROP, or the server kills the open connection
    await admin.query(`DROP DATABASE IF EXISTS ${scratchName} WITH (FORCE)`);
    await admin.end();
    rmSync(BASE_DIR, { recursive: true, force: true });
  }
}

main().catch((e: unknown) => {
  console.error(
    `[migration-check] FAILED: ${e instanceof Error ? ('stderr' in e && String(e.stderr)) || e.message : String(e)}`,
  );
  process.exit(1);
});
