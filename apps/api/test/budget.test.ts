/**
 * The timeout budget of docs/201/T-41-resilience.md, Decision 1, as a test: the wait closest to the problem must give up FIRST,
 * so the error names the real cause. Change one number without the others and this goes red.
 *
 *   Postgres connect < statement < nginx read < browser   (and nginx connect < nginx read; Node headers < request)
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { REDIS_COMMAND_TIMEOUT_MS, REDIS_CONNECT_TIMEOUT_MS } from '../src/http/redisStore.js';
import { SERVER_LIMITS } from '../src/limits.js';
import { testEnv } from './helpers.js';

const root = resolve(import.meta.dirname, '../../..');
const nginx = readFileSync(resolve(root, 'apps/web/nginx.conf'), 'utf8');
const client = readFileSync(resolve(root, 'apps/web/src/shared/api/client.ts'), 'utf8');

/** `proxy_read_timeout 30s;` -> 30000. Fails loudly when the directive is missing (nginx's own default is 60 s). */
function nginxMs(directive: string): number {
  const m = new RegExp(`^\\s*${directive}\\s+(\\d+)(ms|s|m)\\s*;`, 'm').exec(nginx);
  if (!m) throw new Error(`${directive} is not set in apps/web/nginx.conf`);
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[m[2] as 'ms' | 's' | 'm'];
}
function webDeadlineMs(): number {
  const m = /REQUEST_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(client);
  if (!m)
    throw new Error('REQUEST_TIMEOUT_MS is not exported from apps/web/src/shared/api/client.ts');
  return Number(m[1]!.replaceAll('_', ''));
}

describe('the timeout budget nests: inner shorter than outer', () => {
  const config = loadConfig(testEnv);
  const connect = config.DB_CONNECT_TIMEOUT_MS;
  const statement = config.DB_STATEMENT_TIMEOUT_MS;
  const nginxConnect = nginxMs('proxy_connect_timeout');
  const nginxRead = nginxMs('proxy_read_timeout');
  const nginxSend = nginxMs('proxy_send_timeout');
  const browser = webDeadlineMs();

  it('database connect < statement < nginx read < browser', () => {
    expect(connect).toBeLessThan(statement);
    expect(statement).toBeLessThan(nginxRead);
    expect(nginxRead).toBeLessThan(browser);
  });

  it('nginx gives up connecting to the API long before it gives up waiting for an answer', () => {
    expect(nginxConnect).toBeLessThan(nginxRead);
    expect(nginxSend).toBeLessThanOrEqual(nginxRead);
  });

  it('a helper (Redis) gives up long before the thing it helps (the database)', () => {
    expect(REDIS_COMMAND_TIMEOUT_MS).toBeLessThan(connect);
    expect(REDIS_CONNECT_TIMEOUT_MS).toBeLessThanOrEqual(connect);
  });

  it('Node waits for the headers less long than for the whole request', () => {
    expect(SERVER_LIMITS.headersTimeoutMs).toBeLessThan(SERVER_LIMITS.requestTimeoutMs);
  });

  it('the numbers in the record are the numbers in the code', () => {
    expect([
      REDIS_COMMAND_TIMEOUT_MS,
      REDIS_CONNECT_TIMEOUT_MS,
      connect,
      statement,
      nginxConnect,
      nginxRead,
      browser,
    ]).toEqual([250, 1000, 2000, 15_000, 5000, 30_000, 35_000]);
  });
});
