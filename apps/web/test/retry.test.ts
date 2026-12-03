/**
 * T-41, subtask 2: the web retries reads that failed for a transient reason, with jitter, and never repeats a write.
 * The policy is src/app/queryClient.ts. Real QueryClient, fake network.
 */
import { MutationObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createQueryClient,
  isTransient,
  RETRY,
  retryDelay,
  shouldRetry,
} from '../src/app/queryClient';
import { ApiError, apiFetch } from '../src/shared/api/client';

afterEach(() => vi.restoreAllMocks());

const err = (status: number, code = 'X', method = 'GET', retryAfterMs?: number) =>
  new ApiError(status, code, 'm', {}, 'a'.repeat(32), {
    method,
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  });
const reply = (status: number, headers: Record<string, string> = {}) =>
  new Response(
    JSON.stringify(status < 400 ? { ok: true } : { error: { code: 'E', message: 'm' } }),
    {
      status,
      headers,
    },
  );

describe('what is worth retrying', () => {
  it.each([
    [err(503), true],
    [err(502), true],
    [err(504), true],
    [err(0, 'NETWORK'), true],
    [err(500), false], // a bug repeats itself
    [err(501), false],
    [err(400), false],
    [err(404), false],
    [err(401), false],
    [err(409), false],
    [err(429), false], // "slow down" is not answered by coming back sooner
    [err(0, 'TIMEOUT'), false], // hung for 35 s: will not be better in 35 s
    [err(503, 'X', 'POST'), false], // never a write
    [err(0, 'NETWORK', 'PATCH'), false],
    [err(503, 'X', 'DELETE'), false],
    [new TypeError('our own bug'), false], // a TypeError we did not wrap is not a network failure
    [new Error('x'), false],
  ])('%s -> %s', (e, expected) => {
    expect(isTransient(e)).toBe(expected);
  });

  it('gives up after two retries', () => {
    expect([0, 1, 2, 3].map((n) => shouldRetry(n, err(503)))).toEqual([true, true, false, false]);
    expect(RETRY.maxRetries).toBe(2);
  });

  it('does not retry when the server asks for longer than we would ever wait', () => {
    expect(shouldRetry(0, err(503, 'X', 'GET', RETRY.capMs))).toBe(true);
    expect(shouldRetry(0, err(503, 'X', 'GET', RETRY.capMs + 1))).toBe(false);
  });
});

describe('the wait: exponential, capped, and random (full jitter)', () => {
  it('the ceiling doubles per attempt and stops at the cap', () => {
    const top = (n: number) => retryDelay(n, err(503), () => 0.999999);
    expect([0, 1, 2, 3, 4, 9].map(top)).toEqual([500, 1000, 2000, 4000, 4000, 4000]);
  });

  it('the floor is zero: it is a random point in [0, ceiling], not "ceiling" (the point of jitter)', () => {
    expect(retryDelay(2, err(503), () => 0)).toBe(0);
  });

  it('a thousand browsers do not come back together', () => {
    const waits = Array.from({ length: 1000 }, () => retryDelay(1, err(503)));
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1000);
    expect(new Set(waits).size).toBeGreaterThan(200); // spread out, not clustered on one value
  });

  it("waits at least as long as the server's Retry-After, plus jitter", () => {
    const e = err(503, 'X', 'GET', 2000);
    expect(retryDelay(0, e, () => 0)).toBe(2000);
    expect(retryDelay(0, e, () => 0.999999)).toBe(2500);
  });
});

describe('through a real QueryClient', () => {
  const run = (path = '/tags') => {
    const client = createQueryClient();
    return client.fetchQuery({
      queryKey: ['t', Math.random()],
      queryFn: ({ signal }) => apiFetch(path, { signal }),
    });
  };
  const noWait = () => vi.spyOn(Math, 'random').mockReturnValue(0); // the delay is random in [0, ceiling]: pin it to 0 so the test is quick

  it('a GET that gets 503 twice and then 200 succeeds, with exactly three requests', async () => {
    noWait();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(503))
      .mockResolvedValueOnce(reply(200));
    await expect(run()).resolves.toEqual({ ok: true });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('a GET that keeps failing stops after 3 requests (1 + 2 retries), not more', async () => {
    noWait();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply(503));
    await expect(run()).rejects.toMatchObject({ status: 503 });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('a network failure is retried and said in words', async () => {
    noWait();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(reply(200));
    await expect(run()).resolves.toEqual({ ok: true });
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(run()).rejects.toMatchObject({
      code: 'NETWORK',
      message: expect.stringMatching(
        /Could not reach the server \(reference [0-9a-f]{32}\)/,
      ) as string,
    });
  });

  it.each([500, 404, 403, 409, 429])('a %i is asked for once and not repeated', async (status) => {
    noWait();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply(status));
    await expect(run()).rejects.toMatchObject({ status });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a 503 that says Retry-After: 30 is not retried (we would not wait that long)', async () => {
    noWait();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => reply(503, { 'Retry-After': '30' }));
    await expect(run()).rejects.toMatchObject({ status: 503, meta: { retryAfterMs: 30_000 } });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a hung GET is bounded and not retried', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(40));
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        (_i, init) =>
          new Promise((_r, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
          ),
      );
    await expect(run()).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a WRITE that fails with 503 is sent once, never repeated', async () => {
    noWait();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply(503));
    const client = createQueryClient();
    const mutation = new MutationObserver(client, {
      mutationFn: () => apiFetch('/questions', { method: 'POST', body: { a: 1 } }),
    });
    await expect(mutation.mutate()).rejects.toMatchObject({ status: 503 });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

it('writes are never retried: said explicitly in the client defaults, not left to the library', () => {
  expect(createQueryClient().getDefaultOptions().mutations?.retry).toBe(false);
});

describe('Retry-After is read as seconds, nothing else', () => {
  it.each([
    ['2', 2000],
    [' 3 ', 3000],
    ['0', 0],
    ['Wed, 21 Oct 2026 07:28:00 GMT', undefined],
    ['-1', undefined],
    ['1.5', undefined],
    ['', undefined],
  ])('%j -> %s', async (header, ms) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply(503, { 'Retry-After': header }));
    const e = (await apiFetch('/tags').catch((x: unknown) => x)) as ApiError;
    expect(e.meta.retryAfterMs).toBe(ms);
  });
});
