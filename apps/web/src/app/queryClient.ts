import { QueryCache, QueryClient } from '@tanstack/react-query';
import { ME_KEY } from '../features/auth/hooks';
import { ApiError } from '../shared/api/client';

/**
 * The retry policy (T-41, docs/201/T-41-resilience.md, Decision 2). It lives here, in the one place that already retried, so that one
 * click is never retried by two layers (3 x 3 = 9 requests).
 *
 *   WHAT   a network failure, or a 502 / 503 / 504, of a GET, or of a write that carries an Idempotency-Key (T-42: the server
 *          does it once per key, so repeating it is safe). Never a 500 (a bug repeats itself), a 4xx, a timeout (a request that
 *          hung for 35 s will not be better in 35 s), and never a write without a key. Mutations still default to no retry: a
 *          mutation opts in by passing `shouldRetry` itself, after someone decided it is safe.
 *   HOW    at most 2 retries, each after a random wait ("full jitter"): between 0 and min(4 s, 500 ms * 2^attempt). The randomness
 *          is the point: without it every browser that failed together comes back together and flattens the server again.
 *   ASKED  when the server sent Retry-After we wait at least that long (plus jitter), and if it asks for more than we would ever
 *          wait we do not retry at all.
 */
export const RETRY = { maxRetries: 2, baseMs: 500, capMs: 4000 } as const;

/** Worth repeating: the failure is about the situation, not the request, and repeating the request changes nothing (a GET, or a keyed write). */
export function isTransient(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.meta.method !== 'GET' && error.meta.keyed !== true) return false;
  return error.code === 'NETWORK' || [502, 503, 504].includes(error.status);
}

export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= RETRY.maxRetries || !isTransient(error)) return false;
  const asked = (error as ApiError).meta.retryAfterMs;
  return asked === undefined || asked <= RETRY.capMs;
}

/** Milliseconds to wait before retry number `failureCount + 1`. `random` is injectable so a test can pin the ends of the range. */
export function retryDelay(failureCount: number, error: unknown, random = Math.random): number {
  const ceiling = Math.min(RETRY.capMs, RETRY.baseMs * 2 ** failureCount);
  const asked = error instanceof ApiError ? error.meta.retryAfterMs : undefined;
  return Math.round((asked ?? 0) + random() * ceiling);
}

export function createQueryClient() {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        // The API already tried to refresh the session. A 401 here means it is really over:
        // mark the user signed out and RequireAuth redirects to the login page.
        if (error instanceof ApiError && error.status === 401 && query.queryKey[0] !== 'me') {
          client.setQueryData(ME_KEY, null);
        }
      },
    }),
    defaultOptions: {
      queries: {
        retry: shouldRetry,
        retryDelay: (failureCount, error) => retryDelay(failureCount, error),
        refetchOnWindowFocus: false,
      },
      // Said out loud, so that a later change of the library's default cannot start repeating writes: a timed-out POST may have
      // succeeded, and repeating it is only safe with an idempotency key. The two mutations that send one opt in themselves (T-42).
      mutations: { retry: false },
    },
  });
  return client;
}
