/**
 * T-46: the worker process stays up. Found while building the deploy: with no REDIS_URL the maintenance timer is the only thing
 * left, it is unref()'d on purpose (so tests can end), and so `node dist/worker.js` printed "worker started" and exited 0. In the
 * default compose stack the housekeeping jobs therefore never ran. T-45 had checked the worker only with Redis, whose connection
 * kept the process alive.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { testEnv } from './helpers.js';

const root = resolve(__dirname, '../../..');

describe('the worker process', () => {
  it('keeps running with no Redis, and exits 0 when told to stop', async () => {
    const env = { ...testEnv } as Record<string, string | undefined>;
    delete env.REDIS_URL;
    // A folder where ../../.env cannot exist, so the developer's own .env (which may set REDIS_URL) cannot change what is tested.
    const cwd = join(mkdtempSync(join(tmpdir(), 'qb-worker-')), 'a', 'b');
    mkdirSync(cwd, { recursive: true });
    const child = spawn(
      process.execPath,
      [resolve(root, 'node_modules/tsx/dist/cli.mjs'), resolve(root, 'apps/api/src/worker.ts')],
      { cwd, env: env as NodeJS.ProcessEnv, stdio: 'pipe' },
    );
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
    try {
      const started = Date.now();
      while (!output.includes('worker started') && Date.now() - started < 20_000) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(output, 'the worker started').toContain('worker started');
      // Measured in compose: the worker lived 11.3 s and exited 0. Idle database connections hold a process up for about 10 s and then
      // close, so a shorter wait passes for a worker that is about to exit.
      await new Promise((r) => setTimeout(r, 14_000));
      expect(child.exitCode, `still running; output so far:\n${output}`).toBeNull();
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
    } finally {
      child.kill('SIGKILL');
    }
  }, 60_000);
});
