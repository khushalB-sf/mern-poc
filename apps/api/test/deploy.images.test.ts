/**
 * T-46 (1): what the Dockerfiles and compose.yaml promise about the images. They read the files as text, like deploy.defaults.test.ts:
 * a rule that only lives in a comment is forgotten by the next person who edits a FROM line.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8');
const compose = read('compose.yaml');
const dockerfiles = { api: read('apps/api/Dockerfile'), web: read('apps/web/Dockerfile') };

/** Every FROM that names a registry image (not an earlier stage of the same file). */
function externalFroms(text: string): string[] {
  const stages = [...text.matchAll(/^FROM \S+ AS (\S+)/gm)].map((m) => m[1]);
  return [...text.matchAll(/^FROM (\S+)/gm)]
    .map((m) => m[1]!)
    .filter((image) => !stages.includes(image));
}
const DIGEST = /^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/;

describe('base images are pinned by digest, in the form Dependabot can bump', () => {
  it('finds the FROM lines (so the checks below are not vacuous)', () => {
    expect(externalFroms(dockerfiles.api)).toHaveLength(2); // build and runtime; `migrate` starts FROM build
    expect(externalFroms(dockerfiles.web)).toHaveLength(2); // node and nginx
  });
  for (const [name, text] of Object.entries(dockerfiles)) {
    it(`every external FROM in the ${name} Dockerfile is tag@sha256:<64 hex>`, () => {
      for (const image of externalFroms(text)) expect(image).toMatch(DIGEST);
    });
  }
  it('every image in compose.yaml that is not one of ours is pinned the same way', () => {
    const images = [...compose.matchAll(/^\s+image: (\S+)$/gm)]
      .map((m) => m[1]!)
      .filter((i) => !i.includes('${'));
    expect(images.length).toBeGreaterThanOrEqual(3); // postgres, redis, caddy
    for (const image of images) expect(image).toMatch(DIGEST);
  });
});

describe('our images are named for the commit they were built from', () => {
  const service = (name: string) =>
    new RegExp(`^ {2}${name}:\\n([\\s\\S]*?)(?=^ {2}\\S)`, 'm').exec(compose)?.[1] ?? '';
  for (const name of ['api', 'migrate', 'web']) {
    it(`${name}: image is IMAGE_REPO/<name>:IMAGE_TAG and the commit is passed as GIT_SHA`, () => {
      const text = service(name);
      expect(text, `${name} in compose.yaml`).not.toBe('');
      expect(text).toMatch(
        /^ {4}image: \$\{IMAGE_REPO:-qb\}\/(api|migrate|web):\$\{IMAGE_TAG:-dev\}$/m,
      );
      expect(text).toContain('GIT_SHA: ${IMAGE_TAG:-unknown}');
    });
  }
  it('the worker is the api image (one thing to scan, tag and ship), not a fourth', () => {
    const image = (s: string) =>
      new RegExp(`^ {2}${s}:\\n[\\s\\S]*?^ {4}image: (\\S+)$`, 'm').exec(compose)?.[1];
    expect(image('worker')).toBeDefined();
    expect(image('worker')).toBe(image('api'));
  });
  for (const [name, text] of Object.entries(dockerfiles)) {
    it(`the ${name} Dockerfile labels the final image with GIT_SHA`, () => {
      expect(text).toContain('ARG GIT_SHA=unknown');
      expect(text).toContain('LABEL org.opencontainers.image.revision=$GIT_SHA');
    });
  }
  it('the label comes after the dependency install, so a new commit does not invalidate the npm ci layers', () => {
    for (const text of Object.values(dockerfiles)) {
      expect(text.lastIndexOf('ARG GIT_SHA')).toBeGreaterThan(text.lastIndexOf('npm ci'));
    }
  });
});

describe('health checks', () => {
  it('the web image carries its own HEALTHCHECK (compose inherits it, docker run and an orchestrator see it)', () => {
    expect(dockerfiles.web).toMatch(/^HEALTHCHECK .*wget .*127\.0\.0\.1:8080/m);
  });
  it('the api image has none: the worker runs it with no HTTP server and would be unhealthy forever', () => {
    expect(dockerfiles.api).not.toMatch(/^HEALTHCHECK/m);
    expect(compose).toMatch(/^ {2}api:\n[\s\S]*?healthcheck:[\s\S]*?\/api\/health/m);
  });
});
