/**
 * T-41: the browser never waits for ever. REQUEST_TIMEOUT_MS is real (35 s); a test cannot wait that long, so AbortSignal.timeout is
 * replaced by a short one and the test checks it was ASKED for the real number.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch, REQUEST_TIMEOUT_MS } from '../src/shared/api/client';

afterEach(() => vi.restoreAllMocks());

/** A fetch that never answers but, like the real one, rejects when its signal aborts. */
function hangingFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(
    (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) return reject(signal.reason); // the real fetch rejects at once for a signal that is already aborted
        signal?.addEventListener('abort', () => reject(signal.reason));
      }),
  );
}
function shortDeadline(ms = 50) {
  const real = AbortSignal.timeout.bind(AbortSignal);
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(ms));
}

describe('the request deadline', () => {
  it("asks for the real budget number (35 s, longer than nginx's 30 s)", async () => {
    const spy = shortDeadline();
    hangingFetch();
    await apiFetch('/questions').catch(() => {});
    expect(spy).toHaveBeenCalledWith(35_000);
    expect(REQUEST_TIMEOUT_MS).toBe(35_000);
  });

  it('a hung call becomes a TIMEOUT error that names the reference, instead of a spinner for ever', async () => {
    shortDeadline();
    hangingFetch();
    const err = await apiFetch('/questions').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 0, code: 'TIMEOUT' });
    expect((err as ApiError).message).toMatch(/took too long.*\(reference [0-9a-f]{32}\)/);
    expect((err as ApiError).traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("the caller's own cancel is still an AbortError, not our TIMEOUT (React Query relies on that)", async () => {
    shortDeadline(5000);
    hangingFetch();
    const controller = new AbortController();
    const pending = apiFetch('/questions', { signal: controller.signal }).catch((e: unknown) => e);
    controller.abort();
    const err = await pending;
    expect(err).not.toBeInstanceOf(ApiError);
    expect((err as Error).name).toBe('AbortError');
  });

  it('fetch gets ONE signal that either the caller or the deadline can fire', async () => {
    shortDeadline(5000);
    const spy = hangingFetch();
    const controller = new AbortController();
    void apiFetch('/questions', { signal: controller.signal }).catch(() => {});
    const signal = spy.mock.calls[0]![1]!.signal!;
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
  });

  it('a body that cannot be turned into JSON is OUR bug: the raw TypeError, fetch never called, not "could not reach the server"', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const err = await apiFetch('/questions', { method: 'POST', body: circular }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TypeError);
    expect(err).not.toBeInstanceOf(ApiError);
    expect(spy).not.toHaveBeenCalled();
  });

  describe('without AbortSignal.any (the build targets browsers that do not have it: Chrome 111, Safari 16.4)', () => {
    // A browser without it would throw a TypeError at the call. Make the call throw, and require that the client never makes it.
    const noAny = () =>
      vi.spyOn(AbortSignal, 'any').mockImplementation(() => {
        throw new TypeError('AbortSignal.any is not a function');
      });

    it('a read with a cancel signal still works, still aborts on cancel, and is not reported as a network failure', async () => {
      const missing = noAny();
      shortDeadline(5000);
      const spy = hangingFetch();
      const controller = new AbortController();
      const pending = apiFetch('/questions', { signal: controller.signal }).catch(
        (e: unknown) => e,
      );
      controller.abort();
      const err = await pending;
      expect((err as Error).name).toBe('AbortError');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(missing).not.toHaveBeenCalled();
    });

    it('a cancel that already happened aborts at once', async () => {
      noAny();
      shortDeadline(5000);
      hangingFetch();
      const controller = new AbortController();
      controller.abort();
      const err = await apiFetch('/questions', { signal: controller.signal }).catch(
        (e: unknown) => e,
      );
      expect((err as Error).name).toBe('AbortError');
    });
  });

  it('a hung session refresh cannot hang every caller that got a 401', async () => {
    shortDeadline();
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input) === '/api/auth/refresh') {
        return new Promise((_r, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'no' } }), {
          status: 401,
        }),
      );
    });
    const err = await apiFetch('/questions').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, code: 'UNAUTHENTICATED' }); // the refresh gave up, so the 401 stands
  });
});
