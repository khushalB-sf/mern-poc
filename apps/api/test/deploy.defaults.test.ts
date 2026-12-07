/**
 * T-43 subtask 4: no published demo value is something a deployment gets by doing nothing. The demo is still available, but a person
 * has to ask for it by writing the password down (.env.example does, and says it is for demos only).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { makeDb, resetDb, testEnv } from './helpers.js';
import { testDatabaseUrl } from './testDb.js';

const root = resolve(__dirname, '../../..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');
const compose = read('compose.yaml');

/** The text of one top-level key of compose.yaml (`x-api-env`) or one service (`  api:`), up to the next sibling. */
function block(name: string): string {
  const topLevel = name.startsWith('x-');
  const start = compose.search(new RegExp(`^${topLevel ? '' : '  '}${name}:`, 'm'));
  expect(start, `${name} in compose.yaml`).toBeGreaterThan(-1);
  const body = start + compose.slice(start).indexOf('\n') + 1; // look for the next sibling after the header line
  const next = compose.slice(body).search(new RegExp(`^${topLevel ? '\\S' : '  \\S'}`, 'm'));
  const text = compose.slice(start, next === -1 ? undefined : body + next);
  expect(text.split('\n').length, `${name} is more than its header line`).toBeGreaterThan(3);
  return text;
}

describe('compose.yaml supplies no demo password', () => {
  it('the block reader finds the shared environment and the services (so the checks below are not vacuous)', () => {
    expect(block('x-api-env')).toContain('JWT_ACCESS_SECRET');
    expect(block('x-api-env')).not.toContain('image: postgres');
    expect(block('migrate')).toContain('target: migrate');
    expect(block('api')).toContain('healthcheck');
    expect(block('web')).toContain('VITE_SHOW_DEMO_ACCOUNTS');
  });

  it('the published value is not written anywhere in it', () => {
    expect(compose).not.toMatch(/Passw0rd/i);
  });

  it('the environment shared by the API and the migrate job does not carry a seed password at all', () => {
    expect(block('x-api-env')).not.toContain('SEED_PASSWORD');
  });

  it('only the one-shot migrate job (the only thing that seeds) receives it, blank unless the operator set one', () => {
    expect(block('migrate')).toContain('SEED_PASSWORD: ${SEED_PASSWORD:-}');
    expect(block('api')).not.toContain('SEED_PASSWORD');
    expect(block('web')).not.toContain('SEED_PASSWORD');
  });

  it('the web image is built with the demo panel off unless asked, in compose and in the Dockerfile', () => {
    expect(block('web')).toContain('VITE_SHOW_DEMO_ACCOUNTS: ${VITE_SHOW_DEMO_ACCOUNTS:-false}');
    expect(read('apps/web/Dockerfile')).toMatch(/^ARG VITE_SHOW_DEMO_ACCOUNTS=false$/m);
  });

  it('the demo is an explicit opt-in: .env.example writes the password down and says it is for demos', () => {
    const example = read('.env.example');
    expect(example).toMatch(/^SEED_PASSWORD=Passw0rd!demo$/m);
    expect(example).toMatch(/DEMO ONLY/);
  });
});

describe('the seed script itself', () => {
  const db = makeDb();
  beforeEach(() => resetDb(db));
  afterAll(() => db.$disconnect());

  it('refuses to seed without a password, says why, and writes nothing', async () => {
    // The isolated qb_test database, never the development one: if this check ever failed to fire, the script would seed it.
    const env = { ...testEnv, DATABASE_URL: testDatabaseUrl() };
    delete (env as Record<string, string | undefined>).SEED_PASSWORD;
    // config/env.ts reads ../../.env from the working directory. Run from a folder where that file cannot exist, so the developer's own
    // .env (which has a SEED_PASSWORD) cannot quietly supply the password this test says is missing, and CI behaves the same as a laptop.
    const nowhere = join(mkdtempSync(join(tmpdir(), 'qb-seed-')), 'a', 'b');
    mkdirSync(nowhere, { recursive: true });
    let failure: { status?: number; stderr?: string } = {};
    try {
      execFileSync(
        process.execPath,
        [resolve(root, 'node_modules/tsx/dist/cli.mjs'), resolve(root, 'apps/api/src/seed/run.ts')],
        { cwd: nowhere, env: env as NodeJS.ProcessEnv, stdio: 'pipe' },
      );
    } catch (e) {
      failure = e as { status?: number; stderr?: string };
    }
    expect(failure.status, 'the script must exit non-zero').toBeGreaterThan(0);
    expect(String(failure.stderr)).toMatch(/SEED_PASSWORD/);
    expect(await db.appUser.count()).toBe(0);
  });
});
