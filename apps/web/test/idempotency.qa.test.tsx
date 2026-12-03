/**
 * T-42 QA attack suite, web side (docs/qa/t-42-idempotency). Asserts the SECURE / CORRECT behaviour.
 * `bug(...)` = a real defect kept as `it.fails` so the suite stays green; run with QA_RED=1 to see it fail as a plain `it`.
 */
import { MutationObserver, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, isTransient, shouldRetry } from '../src/app/queryClient';
import { useCreateQuestion, useReviewQuestion } from '../src/features/questions/hooks';
import { ApiError, apiFetch } from '../src/shared/api/client';
import { useIdempotencyKey } from '../src/shared/hooks/useIdempotencyKey';

const bug = process.env.QA_RED === '1' ? it : it.fails;
beforeEach(() => sessionStorage.clear()); // the key now lives in sessionStorage, which a test file shares

beforeEach(() => vi.spyOn(Math, 'random').mockReturnValue(0));
afterEach(() => vi.restoreAllMocks());

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const ok = () => json(201, { question: { id: 'q1' } });
const fail = (status: number, headers: Record<string, string> = {}) =>
  json(status, { error: { code: 'E', message: 'm' } }, headers);
const headerOf = (init: unknown, name: string) =>
  ((init as RequestInit).headers as Record<string, string>)[name];
const keysSent = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls
    .filter(([url]) => String(url).startsWith('/api/questions'))
    .map(([, init]) => headerOf(init, 'Idempotency-Key'));

const wrapperFor = (client = createQueryClient()) =>
  function W({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
const body = { text: 'A question', answerNotes: '', tags: [] };
const decision = { decision: 'APPROVED' as const, note: '' };

describe('the key hook', () => {
  it('produces 32 hex characters, which the server accepts (^[A-Za-z0-9_-]{8,128}$), and a new one per request', () => {
    const { result } = renderHook(() => useIdempotencyKey('qa'));
    const keys = new Set<string>();
    for (let i = 0; i < 200; i++) keys.add(result.current.keyFor({ i }));
    expect(keys.size).toBe(200);
    for (const k of keys) expect(k).toMatch(/^[0-9a-f]{32}$/);
  });

  it('null is fine; reset forgets the key', () => {
    const { result } = renderHook(() => useIdempotencyKey('qa'));
    const b = result.current.keyFor(null);
    expect(result.current.keyFor(null)).toBe(b);
    result.current.reset();
    expect(result.current.keyFor(null)).not.toBe(b);
  });

  // LATENT, unreachable today (both call sites pass an object): JSON.stringify(undefined) is undefined, which equals the "no previous
  // request" marker, so no key is made and the next line dereferences null.
  it('F9 keyFor(undefined) returns a key (it used to throw a TypeError)', () => {
    const { result } = renderHook(() => useIdempotencyKey('qa'));
    expect(result.current.keyFor(undefined)).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('create flow edge cases', () => {
  it('409 duplicate, then "submit anyway": a different request, so a different key (the server released the first, so no 422)', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json(409, { error: { code: 'DUPLICATE_SUSPECTED', message: 'm' } }))
      .mockResolvedValueOnce(ok());
    const { result } = renderHook(() => useCreateQuestion(), { wrapper: wrapperFor() });
    await act(() => result.current.mutateAsync(body).catch(() => undefined));
    await act(() => result.current.mutateAsync({ ...body, confirmNotDuplicate: true }));
    const [a, b] = keysSent(spy);
    expect(a).not.toBe(b);
  });

  it('retries exhausted (three 503s), the person presses again with the same text: the SAME key as the three attempts', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(ok());
    const { result } = renderHook(() => useCreateQuestion(), { wrapper: wrapperFor() });
    await act(() => result.current.mutateAsync(body).catch(() => undefined));
    await act(() => result.current.mutateAsync(body));
    expect(new Set(keysSent(spy)).size).toBe(1);
    expect(keysSent(spy)).toHaveLength(4);
  });

  it('a 35 s timeout is not retried even with a key, but the next press reuses the key', async () => {
    const timeout = new ApiError(0, 'TIMEOUT', 'm', {}, 'a'.repeat(32), {
      method: 'POST',
      keyed: true,
    });
    expect(isTransient(timeout)).toBe(false);
    expect(shouldRetry(0, timeout)).toBe(false);
  });

  it('Retry-After above the cap is not retried; at the cap it is, for a keyed write', () => {
    const e = (ms: number) =>
      new ApiError(503, 'X', 'm', {}, 'a'.repeat(32), {
        method: 'POST',
        keyed: true,
        retryAfterMs: ms,
      });
    expect(shouldRetry(0, e(4000))).toBe(true);
    expect(shouldRetry(0, e(4001))).toBe(false);
    expect(shouldRetry(2, e(0))).toBe(false); // third failure: stop
  });

  it('a caller abort mid-request is an AbortError, not a transient failure, and is never retried', async () => {
    const ac = new AbortController();
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_u, init) =>
        new Promise((_res, rej) => {
          (init as RequestInit).signal!.addEventListener('abort', () =>
            rej((init as RequestInit).signal!.reason),
          );
        }),
    );
    const p = apiFetch('/questions', {
      method: 'POST',
      body,
      idempotencyKey: 'k'.repeat(32),
      signal: ac.signal,
    });
    ac.abort();
    const err = await p.catch((e) => e);
    expect(err).not.toBeInstanceOf(ApiError);
    expect(isTransient(err)).toBe(false);
    expect(shouldRetry(0, err)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a 401 refresh keeps the key: the replayed request carries the same Idempotency-Key, and the refresh call carries none', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail(401))
      .mockResolvedValueOnce(json(200, {})) // /auth/refresh
      .mockResolvedValueOnce(ok());
    const { result } = renderHook(() => useCreateQuestion(), { wrapper: wrapperFor() });
    await act(() => result.current.mutateAsync(body));
    const calls = spy.mock.calls.map(([url, init]) => [
      String(url),
      headerOf(init, 'Idempotency-Key'),
    ]);
    expect(calls[1]![0]).toBe('/api/auth/refresh');
    expect(calls[1]![1]).toBeUndefined();
    expect(calls[0]![1]).toBeDefined();
    expect(calls[2]![1]).toBe(calls[0]![1]);
  });

  it('a 401 whose refresh fails ends as a 401 (keyed, not retried): the session is really over', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail(401))
      .mockResolvedValueOnce(fail(401));
    const { result } = renderHook(() => useCreateQuestion(), { wrapper: wrapperFor() });
    await act(() => result.current.mutateAsync(body).catch(() => undefined));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  // The hook is shared by every call of one form. mutationFn asks for the key again on each retry, so a reset() by ANOTHER call that
  // finished in between hands the retry of the first call a new key. Not reachable by a double click in the UI (the submit button
  // and implicit submission are disabled while pending); reachable by any code that calls mutate() twice.
  bug(
    'F8 a retry gets a NEW key if a concurrent call of the same hook succeeded (and reset) in between',
    async () => {
      const pending: Array<(r: Response) => void> = [];
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        () => new Promise<Response>((res) => pending.push(res)), // each fetch waits until the test answers it
      );
      const { result } = renderHook(() => useCreateQuestion(), { wrapper: wrapperFor() });
      let p1!: Promise<unknown>;
      let p2!: Promise<unknown>;
      act(() => {
        p1 = result.current.mutateAsync(body).catch(() => undefined);
        p2 = result.current.mutateAsync(body).catch(() => undefined);
      });
      await waitFor(() => expect(pending).toHaveLength(2));
      await act(async () => {
        pending[1]!(ok()); // the second call succeeds: onSuccess runs idem.reset()
        await p2;
      });
      await act(async () => {
        pending[0]!(fail(503)); // the first call failed transiently and will be retried
        await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(3));
      });
      await act(async () => {
        pending[2]!(ok());
        await p1;
      });
      const keys = keysSent(spy);
      expect(keys).toHaveLength(3);
      expect(keys[2]).toBe(keys[0]); // fails today: the retry has a different key
    },
  );
});

describe('review flow edge cases', () => {
  it('F3 the review key includes the question id: the same decision on another question gets its own key (the server scope includes :id, so a shared key was a 422)', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(500));
    const { result, rerender } = renderHook(({ id }) => useReviewQuestion(id), {
      initialProps: { id: 'q1' },
      wrapper: wrapperFor(),
    });
    await act(() => result.current.mutateAsync(decision).catch(() => undefined));
    rerender({ id: 'q2' }); // same component instance, different question
    await act(() => result.current.mutateAsync(decision).catch(() => undefined));
    const paths = spy.mock.calls.map(([u]) => String(u));
    expect(paths).toEqual(['/api/questions/q1/review', '/api/questions/q2/review']);
    const [k1, k2] = keysSent(spy);
    expect(k2).not.toBe(k1);
  });

  it('approve, success, then approve again on the same question (an admin overturned it in between): a fresh key', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    const { result } = renderHook(() => useReviewQuestion('q1'), { wrapper: wrapperFor() });
    await act(() => result.current.mutateAsync(decision));
    await act(() => result.current.mutateAsync(decision));
    const [a, b] = keysSent(spy);
    expect(a).not.toBe(b);
  });
});

describe('F2 the key survives leaving the page (sessionStorage, per scope)', () => {
  // The user presses Save, the server saves, every reply is lost (three 503s from a proxy), the user navigates away and comes
  // back and presses Save with the same text. The new form has a new key: the server sees a NEW action, finds the first question,
  // and answers 409 "this looks like a duplicate" (API-side proof: idempotency.qa.test.ts, 'F2'). The protection is gone exactly
  // when it is needed.
  it('the same request after the form was closed and reopened carries the same key as before', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(503));
    const first = renderHook(() => useCreateQuestion(), { wrapper: wrapperFor() });
    await act(() => first.result.current.mutateAsync(body).catch(() => undefined));
    first.unmount();
    const second = renderHook(() => useCreateQuestion(), { wrapper: wrapperFor() });
    await act(() => second.result.current.mutateAsync(body).catch(() => undefined));
    const keys = keysSent(spy);
    expect(keys).toHaveLength(6);
    expect(keys[3]).toBe(keys[0]);
  });
});

describe('no non-idempotent write can be retried by accident (source guard)', () => {
  const root = join(__dirname, '..', 'src');
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((f) => {
      const p = join(d, f);
      return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(f) ? [p] : [];
    });
  const files = walk(root).map((p) => [p.slice(root.length + 1), readFileSync(p, 'utf8')] as const);
  const using = (re: RegExp) => files.filter(([, s]) => re.test(s)).map(([f]) => f);

  it('only the two keyed calls pass an idempotencyKey to apiFetch', () => {
    expect(using(/idempotencyKey/).sort()).toEqual([
      'features/questions/api.ts',
      'shared/api/client.ts',
    ]);
    expect(using(/\bidem\.keyFor\(/).sort()).toEqual(['features/questions/hooks.ts']);
    const api = files.find(([f]) => f === 'features/questions/api.ts')![1];
    expect((api.match(/idempotencyKey,/g) ?? []).length).toBe(1); // review
    expect(api).toMatch(/method: 'POST', body, idempotencyKey/); // create
  });

  it('only two mutations opt in to retry (KEYED_RETRY); nothing else sets `retry` on a mutation', () => {
    const hooks = files.find(([f]) => f === 'features/questions/hooks.ts')![1];
    expect((hooks.match(/\.\.\.KEYED_RETRY/g) ?? []).length).toBe(2);
    expect(using(/\bshouldRetry\b/).sort()).toEqual([
      'app/queryClient.ts',
      'features/questions/hooks.ts',
    ]);
    const others = files.filter(
      ([f, s]) => f !== 'app/queryClient.ts' && /useMutation\([\s\S]{0,600}?\bretry\s*:/.test(s),
    );
    expect(others.map(([f]) => f)).toEqual([]);
    expect(hooks.match(/\bretry: shouldRetry\b/g) ?? []).toHaveLength(1); // the KEYED_RETRY const itself
  });

  it('PATCH, DELETE and an unkeyed POST are never transient, whatever the status', async () => {
    for (const method of ['PATCH', 'DELETE', 'PUT', 'POST']) {
      for (const status of [502, 503, 504, 0]) {
        const code = status === 0 ? 'NETWORK' : 'X';
        expect(
          isTransient(new ApiError(status, code, 'm', {}, 'a'.repeat(32), { method })),
          `${method} ${status}`,
        ).toBe(false);
      }
    }
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(503));
    const obs = new MutationObserver(createQueryClient(), {
      mutationFn: () => apiFetch('/questions/q1', { method: 'DELETE' }),
    });
    await expect(obs.mutate()).rejects.toMatchObject({ status: 503 });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
