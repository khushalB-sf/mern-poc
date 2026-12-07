/** T-45 (1): the worker is the API image started another way, and it is not a web server. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const compose = readFileSync(resolve(root, 'compose.yaml'), 'utf8');
const worker = /^ {2}worker:\n([\s\S]*?)(?=^ {2}\S)/m.exec(compose)?.[1] ?? '';

describe('compose: the worker service', () => {
  it('is found (so the checks below are not vacuous)', () => {
    expect(worker).toContain('image:');
  });
  it('is the API image (no fourth image to scan) and builds nothing itself: two builds of one image name collide (T-46)', () => {
    expect(worker).not.toMatch(/^ {4}build:/m);
    expect(worker).not.toMatch(/target:/);
  });
  it("starts the worker entry with `entrypoint`, because `command` would only append to the image's ENTRYPOINT", () => {
    expect(worker).toContain("entrypoint: ['node', 'dist/worker.js']");
    expect(worker).not.toMatch(/^\s+command:/m);
  });
  it('publishes no port and has no health check URL: it serves no HTTP', () => {
    expect(worker).not.toMatch(/ports:/);
    expect(worker).not.toMatch(/healthcheck:/);
  });
  it('waits for the migrations like the API does', () => {
    expect(worker).toContain('service_completed_successfully');
  });
});

const redis = /^ {2}redis:\n([\s\S]*?)(?=^ {2}\S)/m.exec(compose)?.[1] ?? '';

describe('compose: the optional Redis for the notification queue (T-45)', () => {
  it('is found, and is off unless the `queue` profile is asked for', () => {
    expect(redis).toContain('image: redis:');
    expect(redis).toContain("profiles: ['queue']");
  });
  it('publishes no port: only the api and the worker reach it', () => {
    expect(redis).not.toMatch(/ports:/);
  });
  it('the worker and the api both take REDIS_URL, blank by default (so the queue is opt-in)', () => {
    expect(worker).toContain('REDIS_URL: ${REDIS_URL:-}');
    expect(compose).toMatch(/^ {6}REDIS_URL: \$\{REDIS_URL:-\}$/m);
  });
});
