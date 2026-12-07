import type http from 'node:http';

/**
 * How long Node waits on a client, chosen instead of inherited (T-41, docs/201/T-41-resilience.md, Decision 1).
 * Node's own defaults are 60 s for the headers and 300 s for the whole request: five minutes for one request to arrive.
 * Behind nginx these are a backstop (nginx has already buffered the request); they matter when something reaches the API directly.
 *
 * The order is a rule, not a taste: headers < request < nginx's read timeout < the browser's deadline. test/budget.test.ts holds it.
 */
export interface ServerLimits {
  readonly headersTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly keepAliveTimeoutMs: number;
  readonly checkIntervalMs: number;
}

export const SERVER_LIMITS: ServerLimits = {
  /** Time to receive the request headers. A browser sends them in one go. */
  headersTimeoutMs: 10_000,
  /** Time to receive the whole request. nginx caps a body at 200 kB, so this is generous. */
  requestTimeoutMs: 30_000,
  /**
   * Idle time before the API closes a kept-alive connection. nginx talks to the API over HTTP/1.0 with no upstream keep-alive,
   * so the classic race (the API closes at the moment a proxy reuses the connection) cannot happen today. It is set explicitly so
   * that changing the proxy (T-47) is a decision someone reads here, not a default nobody knew about.
   */
  keepAliveTimeoutMs: 5_000,
  /**
   * How often Node CHECKS the two timeouts above (its default is 30 000 ms). Measured: with headersTimeout 300 ms and the default
   * check interval, a connection that stalls after half a request line was still open after 3 s; with the interval at 100 ms it
   * got a 408 at 306 ms. So a 10 s headersTimeout without this is really "10 s to 40 s". It can only be given when the server
   * is created (http.createServer), not afterwards.
   */
  checkIntervalMs: 1_000,
} as const;

export function applyServerLimits(
  server: http.Server,
  limits: typeof SERVER_LIMITS = SERVER_LIMITS,
) {
  server.headersTimeout = limits.headersTimeoutMs;
  server.requestTimeout = limits.requestTimeoutMs;
  server.keepAliveTimeout = limits.keepAliveTimeoutMs;
}
