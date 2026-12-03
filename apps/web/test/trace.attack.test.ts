/**
 * T-39 QA: attacks on the browser half of the correlation id. Complements trace.test.ts: boundaries of the 5xx reference, a
 * hostile server body, the refresh that fails, concurrent 401s, and a broken random source.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch } from '../src/shared/api/client';
import { newTraceId } from '../src/shared/api/trace';

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const headerOf = (call: unknown[]) =>
  ((call[1] as RequestInit).headers as Record<string, string>).traceparent!;
const traceOf = (call: unknown[]) => headerOf(call).split('-')[1]!;

afterEach(() => vi.restoreAllMocks());

describe('the 5xx reference: exact boundary, never from the server', () => {
  it.each([
    [499, false],
    [500, true],
    [503, true],
    [599, true],
    [400, false],
    [429, false],
  ])('status %i: reference appended = %s', async (status, appended) => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => json(status, { error: { code: 'X', message: 'msg' } }));
    const err = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    expect(err.message).toBe(appended ? `msg (reference ${traceOf(spy.mock.calls[0]!)})` : 'msg');
  });

  it('a server that tries to supply its own traceId or reference cannot change what the client reports', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        json(500, { error: { code: 'X', message: 'x', traceId: 'forged', reference: 'forged' } }),
      );
    const err = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    expect(err.traceId).toBe(traceOf(spy.mock.calls[0]!));
    expect(err.message).not.toContain('forged');
    expect(err.details).toMatchObject({ traceId: 'forged' }); // kept as data, never promoted to the id
  });

  it('a 500 on an /auth/ call (login) also gets a reference', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(500, { error: { message: 'down' } }));
    const err = (await apiFetch('/auth/login', { method: 'POST', body: {} }).catch(
      (e: unknown) => e,
    )) as ApiError;
    expect(err.message).toMatch(/^down \(reference [0-9a-f]{32}\)$/);
  });

  it('an empty error body (no JSON at all) still names the status and the reference', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 500 }));
    const err = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    expect(err.message).toMatch(/^Request failed \(500\) \(reference [0-9a-f]{32}\)$/);
  });
});

describe('401, refresh and retry', () => {
  it('a refresh that fails: the original 401 surfaces with its trace id, one refresh, no retry, no loop', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) =>
        String(input) === '/api/auth/refresh'
          ? json(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } })
          : json(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }),
      );
    const err = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    expect(err.status).toBe(401);
    expect(spy).toHaveBeenCalledTimes(2); // the call and the refresh, nothing else
    expect(err.traceId).toBe(traceOf(spy.mock.calls[0]!));
    expect(err.message).toBe('no'); // a 401 gets no reference
  });

  it('a second 401 on the retry stops after one retry (3 calls) and keeps the one trace', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) =>
        String(input) === '/api/auth/refresh' ? new Response(null, { status: 204 }) : json(401, {}),
      );
    const err = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    expect(spy).toHaveBeenCalledTimes(3);
    expect(new Set(spy.mock.calls.map(traceOf)).size).toBe(1);
    expect(err.traceId).toBe(traceOf(spy.mock.calls[0]!));
  });

  it('OBSERVATION: two parallel 401s share one refresh (single flight); that refresh is in ONE of the two traces, never both', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/api/auth/refresh') return new Response(null, { status: 204 });
      const retried = spy.mock.calls.filter((c) => String(c[0]) === url).length > 1;
      void init;
      return retried ? json(200, {}) : json(401, {});
    });
    await Promise.all([apiFetch('/tags'), apiFetch('/departments')]);
    const refreshes = spy.mock.calls.filter((c) => String(c[0]) === '/api/auth/refresh');
    expect(refreshes).toHaveLength(1);
    const a = traceOf(spy.mock.calls.find((c) => String(c[0]) === '/api/tags')!);
    const b = traceOf(spy.mock.calls.find((c) => String(c[0]) === '/api/departments')!);
    const r = traceOf(refreshes[0]!);
    expect([a, b]).toContain(r);
    expect(a).not.toBe(b);
    // Each call and its own retry still share a trace.
    for (const path of ['/api/tags', '/api/departments']) {
      const ids = spy.mock.calls.filter((c) => String(c[0]) === path).map(traceOf);
      expect(new Set(ids).size).toBe(1);
    }
  });
});

describe('the random source', () => {
  it('1000 ids: all valid, all different', () => {
    const ids = new Set(Array.from({ length: 1000 }, newTraceId));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
  });

  // QA finding F2 (fixed): a random source that only ever returns zeros makes newTraceId loop forever, and apiFetch calls it first, so
  // every API call would freeze the tab. The mock stops the loop after 1000 draws so the test itself cannot hang.
  it('a broken random source (always zeros) neither spins nor makes an invalid id', () => {
    let draws = 0;
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((buf: Uint8Array) => {
      draws += 1;
      if (draws > 1000) throw new Error('STOP: the loop is still drawing after 1000 attempts');
      buf.fill(0);
      return buf;
    }) as never);
    const id = newTraceId();
    expect(draws).toBeLessThanOrEqual(10);
    expect(id).toMatch(/^[0-9a-f]{31}1$/); // not all zero: the spec forbids it
  });
});
