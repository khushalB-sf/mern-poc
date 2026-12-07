/**
 * Thin fetch wrapper. Authentication lives entirely in httpOnly cookies the browser manages, so
 * this code never sees or stores a token. On a 401 it refreshes the session once and retries.
 */
import { newTraceId, traceparent } from './trace';

/**
 * How long the browser waits for ONE call before giving up. It is the outermost wait: nginx gives up on the API at 30 s and the API's
 * statement timeout is 15 s, so a slow server answers (503) before this fires (docs/201/T-41-resilience.md, Decision 1;
 * apps/api/test/budget.test.ts holds the order). Without it a hung request was a spinner for ever.
 */
export const REQUEST_TIMEOUT_MS = 35_000;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    /** The correlation id of the request that failed: what to quote when reporting it (T-39). */
    readonly traceId?: string,
    /** What the retry policy needs (src/app/queryClient.ts): the HTTP method, and the server's Retry-After in ms when it sent one. */
    readonly meta: { method?: string; retryAfterMs?: number; keyed?: boolean } = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Retry-After is seconds (or a date, which the API never sends). Anything else is "no advice". */
function retryAfterMs(header: string | null): number | undefined {
  if (header === null || !/^\d+$/.test(header.trim())) return undefined;
  return Number(header) * 1000;
}

let refreshing: Promise<boolean> | null = null;

/**
 * Single-flight: concurrent 401s share one refresh request. Refresh tokens rotate and a replayed
 * token revokes the session, so two parallel refreshes would log the user out. The Web Lock extends
 * the same guarantee across browser tabs, which share the cookie.
 */
function refreshSession(traceId: string): Promise<boolean> {
  refreshing ??= (async () => {
    const run = async () => {
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { traceparent: traceparent(traceId) },
        // Every caller that got a 401 waits on this one call (single-flight), so a hung refresh would hang them all.
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return res.ok;
    };
    try {
      return navigator.locks ? await navigator.locks.request('qb-refresh', run) : await run();
    } catch {
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal | undefined;
  /** Internal: set on the retry so a second 401 cannot loop. */
  retried?: boolean;
  /** Internal: a retry keeps the trace id, so the failed call, the refresh and the retry read as one story. */
  traceId?: string;
  /**
   * Makes a POST safe to repeat (T-42): the server does the work once per key and answers a repeat without doing it again. The error
   * thrown then says `keyed`, which is what lets the retry policy repeat this write and no other.
   */
  idempotencyKey?: string;
}

/**
 * One signal that aborts, with the same reason, when either of two does. This is `AbortSignal.any`, written out: that one needs
 * Chrome 116 / Firefox 124 / Safari 17.4, and the build targets Chrome 111 / Firefox 114 / Safari 16.4 (Vite's default), so a
 * browser we say we support could fail every request. `AbortSignal.timeout` (Chrome 103, Firefox 100, Safari 16) is inside the floor.
 */
function either(a: AbortSignal, b: AbortSignal): AbortSignal {
  const both = new AbortController();
  for (const source of [a, b]) {
    if (source.aborted) {
      both.abort(source.reason);
      break;
    }
    source.addEventListener('abort', () => both.abort(source.reason), { once: true });
  }
  return both.signal;
}

export async function apiFetch<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal, retried = false, idempotencyKey } = opts;
  const traceId = opts.traceId ?? newTraceId();
  // The caller's cancel (navigation, a newer query) and our deadline are two different reasons to stop. They are combined so either
  // one aborts, but only OUR deadline becomes an error the person sees: a cancel stays the AbortError React Query expects.
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  // Everything that can throw while PREPARING the request (a body that cannot be turned into JSON, a header) is built here, outside the
  // try below: that try turns a TypeError into "could not reach the server", and a bug of ours must not be mistaken for the network.
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    signal: signal ? either(signal, deadline) : deadline,
    headers: {
      traceparent: traceparent(traceId),
      ...(idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? null : JSON.stringify(body),
  };
  const keyed = idempotencyKey === undefined ? {} : { keyed: true };
  let res: Response;
  try {
    res = await fetch(`/api${path}`, init);
  } catch (err) {
    // Ours only if the thing that aborted fetch IS our deadline's own reason (whichever signal fires first wins; no race).
    if (err === deadline.reason) {
      throw new ApiError(
        0,
        'TIMEOUT',
        `The server took too long to answer (reference ${traceId})`,
        {},
        traceId,
        { method, ...keyed },
      );
    }
    // fetch rejects with a TypeError when no answer could be had at all (offline, refused, reset). Said in words, and tagged so
    // the retry policy can tell it from a bug in our own code that also throws a TypeError.
    if (err instanceof TypeError) {
      throw new ApiError(
        0,
        'NETWORK',
        `Could not reach the server (reference ${traceId})`,
        {},
        traceId,
        { method, ...keyed },
      );
    }
    throw err;
  }
  const isAuthCall = path.startsWith('/auth/');
  if (res.status === 401 && !retried && !isAuthCall && (await refreshSession(traceId))) {
    return apiFetch<T>(path, { ...opts, retried: true, traceId });
  }

  if (res.ok) {
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  let error: { code?: string; message?: string; [k: string]: unknown } = {};
  try {
    error = ((await res.json()) as { error?: typeof error }).error ?? {};
  } catch {
    // non-JSON error body (e.g. a proxy error page): fall through to the generic message
  }
  const { code, message, ...details } = error;
  const text = message ?? `Request failed (${res.status})`;
  // A server fault is the one error a person cannot fix, so it ends with the id that finds it in the logs. It is
  // added here, in the client, from the id this browser made: no id travels in a response body (SEC-04).
  throw new ApiError(
    res.status,
    code ?? 'UNKNOWN',
    res.status >= 500 ? `${text} (reference ${traceId})` : text,
    details,
    traceId,
    {
      method,
      ...keyed,
      ...(retryAfterMs(res.headers.get('Retry-After')) !== undefined && {
        retryAfterMs: retryAfterMs(res.headers.get('Retry-After'))!,
      }),
    },
  );
}
