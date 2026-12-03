/**
 * T-42, web side: one Idempotency-Key per request, reused on a retry, rotated when the request changes or succeeds, and the two
 * keyed writes (and only those) retried on a transient failure. Real hooks and QueryClient, fake network.
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient, isTransient } from '../src/app/queryClient';
import { ApiError, apiFetch } from '../src/shared/api/client';
import { useCreateQuestion, useReviewQuestion } from '../src/features/questions/hooks';

beforeEach(() => {
  sessionStorage.clear(); // the key lives in sessionStorage, which the tests of one file share
  vi.spyOn(Math, 'random').mockReturnValue(0);
}); // the retry wait is random in [0, ceiling]: pin it so the test is quick
afterEach(() => vi.restoreAllMocks());

const ok = () => new Response(JSON.stringify({ question: { id: 'q1' } }), { status: 201 });
const fail = (status: number) =>
  new Response(JSON.stringify({ error: { code: 'E', message: 'm' } }), { status });
const keysSent = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map(
    ([, init]) => ((init as RequestInit).headers as Record<string, string>)['Idempotency-Key'],
  );

const setup = <T,>(hook: () => T) => {
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(hook, { wrapper });
};
const body = { text: 'A question', answerNotes: '', tags: [] };

describe('the key', () => {
  it('the same request twice (a double click) carries the same key; a changed request carries a new one', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(409));
    const { result } = setup(useCreateQuestion);
    for (const b of [body, body, { ...body, text: 'A corrected question' }])
      await act(() => result.current.mutateAsync(b).catch(() => undefined));
    const [a, b, c] = keysSent(spy);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  it('after a success the next action gets a fresh key (approve, overturn, approve again must not replay)', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ok());
    const { result } = setup(() => useReviewQuestion('q1'));
    const decision = { decision: 'APPROVED' as const, note: '' };
    await act(() => result.current.mutateAsync(decision));
    await act(() => result.current.mutateAsync(decision));
    const [first, second] = keysSent(spy);
    expect(second).not.toBe(first);
  });

  it('the same form reopened in the same tab keeps its key (a retry after a lost reply must find it)', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(409));
    const first = setup(useCreateQuestion);
    await act(() => first.result.current.mutateAsync(body).catch(() => undefined));
    first.unmount(); // the person leaves the form...
    const again = setup(useCreateQuestion); // ...and comes back
    await act(() => again.result.current.mutateAsync(body).catch(() => undefined));
    const [a, b] = keysSent(spy);
    expect(b).toBe(a);
  });

  it('a second tab is a second action: its own sessionStorage, so its own key', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(409));
    const tabA = setup(useCreateQuestion);
    await act(() => tabA.result.current.mutateAsync(body).catch(() => undefined));
    sessionStorage.clear(); // what a different tab starts with
    const tabB = setup(useCreateQuestion);
    await act(() => tabB.result.current.mutateAsync(body).catch(() => undefined));
    const [a, b] = keysSent(spy);
    expect(b).not.toBe(a);
  });

  it('what is stored is a fingerprint of the request, never the draft text', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(409));
    const { result } = setup(useCreateQuestion);
    await act(() =>
      result.current.mutateAsync({ ...body, text: 'SECRET-DRAFT-TEXT' }).catch(() => undefined),
    );
    const stored = JSON.stringify({ ...sessionStorage });
    expect(stored).toContain('qb-idem:create');
    expect(stored).not.toContain('SECRET-DRAFT-TEXT');
  });
});

describe('retrying a keyed write', () => {
  it('a create that gets 503 twice and then succeeds is sent three times with ONE key', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(fail(503))
      .mockResolvedValueOnce(ok());
    const { result } = setup(useCreateQuestion);
    await act(() => result.current.mutateAsync(body));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const keys = keysSent(spy);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
  });

  it('a lost reply (network failure) is retried with the same key', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(ok());
    const { result } = setup(() => useReviewQuestion('q1'));
    await act(() => result.current.mutateAsync({ decision: 'APPROVED', note: '' }));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(new Set(keysSent(spy)).size).toBe(1);
  });

  it.each([500, 409, 422, 400])(
    'a %s is not retried (a bug repeats, a refusal stays a refusal)',
    async (status) => {
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(status));
      const { result } = setup(useCreateQuestion);
      await act(() => result.current.mutateAsync(body).catch(() => undefined));
      expect(spy).toHaveBeenCalledTimes(1);
    },
  );

  it('stops after two retries', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(503));
    const { result } = setup(useCreateQuestion);
    await act(() => result.current.mutateAsync(body).catch(() => undefined));
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

describe('the policy stays closed for everything else', () => {
  const err = (method: string, keyed?: boolean) =>
    new ApiError(503, 'X', 'm', {}, 'a'.repeat(32), { method, ...(keyed && { keyed }) });

  it('a write is transient only when it carries a key', () => {
    expect(isTransient(err('POST', true))).toBe(true);
    expect(isTransient(err('POST'))).toBe(false);
    expect(isTransient(err('PATCH'))).toBe(false);
    expect(isTransient(err('DELETE'))).toBe(false);
  });

  it('apiFetch marks the error of a keyed call, and only that', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(503));
    await expect(
      apiFetch('/x', { method: 'POST', idempotencyKey: 'k'.repeat(16) }),
    ).rejects.toMatchObject({
      meta: { keyed: true },
    });
    await expect(apiFetch('/x', { method: 'POST' })).rejects.not.toMatchObject({
      meta: { keyed: true },
    });
  });

  it('a mutation without its own opt-in is still never retried', async () => {
    const { MutationObserver } = await import('@tanstack/react-query');
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => fail(503));
    const mutation = new MutationObserver(createQueryClient(), {
      mutationFn: () => apiFetch('/questions/q1', { method: 'PATCH', body: { a: 1 } }),
    });
    await expect(mutation.mutate()).rejects.toMatchObject({ status: 503 });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
