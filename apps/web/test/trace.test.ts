import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch } from '../src/shared/api/client';
import { newTraceId, traceparent } from '../src/shared/api/trace';

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;
const sent = (spy: ReturnType<typeof vi.spyOn>, i: number) =>
  ((spy.mock.calls[i]![1] as RequestInit).headers as Record<string, string>).traceparent!;

afterEach(() => vi.restoreAllMocks());

describe('trace ids (T-39)', () => {
  it('a trace id is 32 lowercase hex characters and a header carries a fresh 16-character span id', () => {
    const id = newTraceId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const a = traceparent(id);
    const b = traceparent(id);
    expect(a).toMatch(TRACEPARENT);
    expect(a.split('-')[1]).toBe(id);
    expect(a).not.toBe(b); // same trace, a new span each time
  });

  it('an all-zero draw is invalid in the spec, so it is drawn again', () => {
    const draws = [new Uint8Array(16), Uint8Array.from({ length: 16 }, () => 7)];
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((buf: Uint8Array) => {
      buf.set(draws.shift() ?? Uint8Array.from({ length: buf.length }, () => 9));
      return buf;
    }) as never);
    expect(newTraceId()).toBe('07'.repeat(16));
  });

  it('every API call sends a traceparent, and two calls are two traces', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json(200, {}));
    await apiFetch('/tags');
    await apiFetch('/questions', { method: 'POST', body: { text: 'x' } });
    const [a, b] = [sent(spy, 0), sent(spy, 1)];
    expect(a).toMatch(TRACEPARENT);
    expect(b).toMatch(TRACEPARENT);
    expect(a.split('-')[1]).not.toBe(b.split('-')[1]);
    // The JSON header is still sent with a body, and only then.
    expect((spy.mock.calls[1]![1] as RequestInit).headers).toMatchObject({
      'Content-Type': 'application/json',
    });
    expect((spy.mock.calls[0]![1] as RequestInit).headers).not.toHaveProperty('Content-Type');
  });

  it('a 401, the refresh and the retry are ONE trace (different spans)', async () => {
    let first = true;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === '/api/auth/refresh') return new Response(null, { status: 204 });
      if (first) {
        first = false;
        return json(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } });
      }
      return json(200, {});
    });
    await apiFetch('/tags');
    const [original, refresh, retry] = [0, 1, 2].map((i) => sent(spy, i).split('-'));
    expect(refresh![1]).toBe(original![1]);
    expect(retry![1]).toBe(original![1]);
    expect(new Set([original![2], refresh![2], retry![2]]).size).toBe(3);
  });

  it('a server error carries the reference the browser itself made; a client error does not', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => json(500, { error: { code: 'INTERNAL', message: 'Boom' } }));
    const err = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    const traceId = sent(spy, 0).split('-')[1]!;
    expect(err.traceId).toBe(traceId);
    expect(err.message).toBe(`Boom (reference ${traceId})`);

    spy.mockImplementation(async () => json(409, { error: { code: 'X', message: 'Conflict' } }));
    const four = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    expect(four.message).toBe('Conflict');
    expect(four.traceId).toMatch(/^[0-9a-f]{32}$/); // still known, for a bug report
  });

  it('a proxy error page (no JSON) also gets a reference', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>Bad gateway</html>', { status: 502 }),
    );
    const err = (await apiFetch('/tags').catch((e: unknown) => e)) as ApiError;
    expect(err.message).toMatch(/^Request failed \(502\) \(reference [0-9a-f]{32}\)$/);
  });
});
