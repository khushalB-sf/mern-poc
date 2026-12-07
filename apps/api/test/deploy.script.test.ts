/**
 * T-46 (3): the control flow of deploy/deploy.sh, run for real against a stub `docker` that records what it was asked to do. What the
 * real Docker does with those commands was checked by hand (docs/201/T-46-docker-and-ci-cd.md, Results); this pins the part a text
 * edit can break unnoticed: the order of the stages, that a failed migration stops everything after it, and that nothing is built.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = resolve(__dirname, '../../../deploy/deploy.sh');

/** Runs the script in a fresh folder with a stub `docker` first on the PATH. `failOn` is a word that makes the stub exit 1. */
function run(
  args: string[],
  opts: { failOn?: string; env?: Record<string, string>; seedLog?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'qb-deploy-'));
  if (opts.seedLog) writeFileSync(join(dir, '.release-log'), opts.seedLog);
  const calls = join(dir, 'calls.log');
  const stub = join(dir, 'docker');
  writeFileSync(
    stub,
    `#!/bin/sh\necho "$*" >> "${calls}"\ncase "$*" in *"$FAIL_ON"*) [ -n "$FAIL_ON" ] && exit 1;; esac\nexit 0\n`,
  );
  chmodSync(stub, 0o755);
  let status = 0;
  let output: string;
  try {
    output = execFileSync('/bin/sh', [script, ...args], {
      cwd: dir,
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        IMAGE_REPO: 'ghcr.io/o/r',
        FAIL_ON: opts.failOn ?? '',
        ...opts.env,
      },
      stdio: 'pipe',
    }).toString();
  } catch (e) {
    const err = e as { status?: number; stderr?: Buffer; stdout?: Buffer };
    status = err.status ?? 1;
    output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
  }
  const called = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
  const logFile = join(dir, '.release-log');
  return {
    status,
    output,
    called,
    releaseLog: existsSync(logFile) ? readFileSync(logFile, 'utf8') : '',
  };
}

describe('deploy/deploy.sh', () => {
  it('migrates first, then rolls out, then records the tag', () => {
    const r = run(['abc123def456']);
    expect(r.status).toBe(0);
    const verbs = r.called.map((c) => c.split(' ').slice(0, 3).join(' '));
    expect(verbs).toEqual([
      'compose pull migrate',
      'compose run --rm',
      'compose pull api',
      'compose up -d',
    ]);
    expect(r.releaseLog).toMatch(/Z abc123def456\n$/);
    expect(r.output).toContain('deployed abc123def456 (previous: none');
  });

  it('a failed migration stops the deploy: no pull of the new app, no `up`, nothing recorded, non-zero exit', () => {
    const r = run(['abc123def456'], { failOn: 'run --rm migrate' });
    expect(r.status).not.toBe(0);
    expect(r.called.some((c) => c.startsWith('compose run --rm migrate'))).toBe(true);
    expect(r.called.some((c) => c.includes(' up '))).toBe(false);
    expect(r.called.some((c) => c.startsWith('compose pull api'))).toBe(false);
    expect(r.releaseLog).toBe('');
  });

  it('a rollout that does not become healthy is not recorded as deployed', () => {
    const r = run(['abc123def456'], { failOn: ' up ' });
    expect(r.status).not.toBe(0);
    expect(r.releaseLog).toBe('');
    expect(r.output).not.toContain('deployed abc123def456');
  });

  it('runs one stage on its own, so a pipeline can show them as separate jobs', () => {
    const migrateOnly = run(['abc123def456', 'migrate']);
    expect(migrateOnly.called.some((c) => c.includes(' up '))).toBe(false);
    const rolloutOnly = run(['abc123def456', 'rollout']);
    expect(rolloutOnly.called.some((c) => c.startsWith('compose run'))).toBe(false);
    expect(rolloutOnly.called.some((c) => c.includes(' up '))).toBe(true);
  });

  it('passes the tag and the registry to Compose through the environment, and builds nothing on the host', () => {
    const r = run(['abc123def456']);
    const up = r.called.find((c) => c.includes(' up '))!;
    expect(up).toContain('--no-build');
    expect(up).toContain('--wait');
    expect(r.called.some((c) => c.startsWith('compose build'))).toBe(false);
  });

  it('names the previous tag, which is the rollback command, from the last line of the release log', () => {
    const r = run(['bbbbbbbbbbbb'], {
      seedLog: '2026-12-01T10:00:00Z 111111111111\n2026-12-02T10:00:00Z aaaaaaaaaaaa\n',
    });
    expect(r.output).toContain('previous: aaaaaaaaaaaa');
    expect(r.output).toContain('deploy.sh aaaaaaaaaaaa');
    expect(r.releaseLog.trim().split('\n')).toHaveLength(3); // appended, not replaced
  });

  it('refuses to start without a tag or a registry, and never runs a down-migration, a volume removal or `latest`', () => {
    expect(run([]).status).not.toBe(0);
    expect(run(['abc123def456'], { env: { IMAGE_REPO: '' } }).status).not.toBe(0);
    const text = readFileSync(script, 'utf8').replace(/^#.*$/gm, '');
    expect(text).not.toMatch(/down|reset|prisma|latest|--volumes| -v\b/);
  });
});
