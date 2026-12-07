/**
 * T-46: scripts/publish-images.sh against a stub `docker`. Found on the first real run on `main`: GHCR answered "denied" to the push of two
 * of the three images, the script printed an empty digest for them and exited 0, and the job went green with images missing. The pipe that
 * read the digest hid the push's exit status. A publish that did not publish must fail.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = resolve(__dirname, '../../../scripts/publish-images.sh');

/** `failPush` names an image whose push is denied; `noDigest` names one whose push exits 0 but prints no digest line; `failLate` names
 * one whose push prints a digest line and then exits non-zero (so only the exit status can tell it failed). */
function run(
  opts: { failPush?: string; noDigest?: string; failLate?: string; wrongId?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'qb-publish-'));
  const calls = join(dir, 'calls.log');
  writeFileSync(
    join(dir, 'ids.txt'),
    `api sha256:id-api\nmigrate sha256:id-migrate\nweb sha256:id-web${opts.wrongId ? 'X' : ''}\n`,
  );
  const stub = join(dir, 'docker');
  writeFileSync(
    stub,
    `#!/bin/sh
echo "$*" >> "${calls}"
case "$1" in
  image) name=\${5#qb-}; echo "sha256:id-\${name%:scan}"; exit 0;;
  tag) exit 0;;
  push)
    echo "The push refers to repository [\${2%:*}]"
    case "$2" in
      *"/$FAIL_PUSH:"*) echo "error from registry: denied" >&2; exit 1;;
      *"/$NO_DIGEST:"*) echo "Layer already exists"; exit 0;;
    esac
    n=\${2##*/}; n=\${n%%:*}
    d=$(printf '%s' "$n-................................................................" | od -An -tx1 | tr -d ' \\n' | cut -c1-64)
    echo "\${2##*:}: digest: sha256:$d size: 856"
    case "$2" in *"/$FAIL_LATE:"*) echo "error: connection reset" >&2; exit 1;; esac
    exit 0;;
esac
exit 0
`,
  );
  chmodSync(stub, 0o755);
  let status = 0;
  let stdout: string;
  let stderr = '';
  try {
    stdout = execFileSync(
      '/bin/sh',
      [script, 'ghcr.io/o/r', 'abc123def456', join(dir, 'ids.txt')],
      {
        cwd: dir,
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          FAIL_PUSH: opts.failPush ?? 'none-such',
          NO_DIGEST: opts.noDigest ?? 'none-such',
          FAIL_LATE: opts.failLate ?? 'none-such',
        },
        stdio: 'pipe',
      },
    ).toString();
  } catch (e) {
    const err = e as { status?: number; stdout?: Buffer; stderr?: Buffer };
    status = err.status ?? 1;
    stdout = `${err.stdout ?? ''}`;
    stderr = `${err.stderr ?? ''}`;
  }
  const called = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
  return { status, stdout, stderr, called };
}

describe('scripts/publish-images.sh', () => {
  it('pushes all three and prints a row with a digest for each', () => {
    const r = run();
    expect(r.status).toBe(0);
    const rows = r.stdout.split('\n').filter((l) => l.startsWith('| '));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatch(/`sha256:[0-9a-f]{64}`/);
  });

  it('fails when the registry denies a push, instead of printing an empty digest and succeeding', () => {
    const r = run({ failPush: 'migrate' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toMatch(/\| migrate \|/);
    expect(r.stderr).toContain('migrate');
  });

  it('stops at the first failed push: the later images are not pushed as if nothing happened', () => {
    const r = run({ failPush: 'migrate' });
    expect(r.called.some((c) => c.startsWith('push') && c.includes('/web:'))).toBe(false);
  });

  it('fails when a push exits 0 but reports no digest (nothing to verify a deploy against)', () => {
    const r = run({ noDigest: 'web' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toMatch(/\| web \|/);
  });

  it('fails on the exit status of the push alone: a digest line in the output does not make a failed push a success', () => {
    const r = run({ failLate: 'migrate' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toMatch(/\| migrate \|/);
    expect(r.called.some((c) => c.startsWith('push') && c.includes('/web:'))).toBe(false);
  });

  it('still refuses an image that is not the scanned one, before pushing anything', () => {
    const r = run({ wrongId: true });
    expect(r.status).toBe(1);
    expect(r.called.some((c) => c.startsWith('push'))).toBe(false);
  });
});
