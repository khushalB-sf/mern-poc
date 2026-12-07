import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Probes (health, readiness, the metrics scrape) come every few seconds from the platform, forever. One line each would be
 * most of the log and bury the real traffic, so a SUCCESSFUL one is not written.
 *
 * Only successes. A probe that fails is the one line you want at 3 a.m. (the database is gone: /api/health/ready is a 503), so
 * it is logged like any other failure. The decision cannot be a path filter alone, because pino-http asks "should this request
 * be ignored" before the response exists; the level function runs when the response is done and can see the status.
 *
 * The metrics middleware is separate and still counts every one of these requests.
 */
const PROBE = /^\/api\/(health(\/(live|ready))?|metrics)\/?$/;

export function accessLogLevel(
  req: IncomingMessage,
  res: ServerResponse,
  err?: Error,
): 'error' | 'warn' | 'info' | 'silent' {
  if (err || res.statusCode >= 500) return 'error';
  if (res.statusCode >= 400) return 'warn';
  // `originalUrl` (Express) keeps the full path; `url` is rewritten while a mounted router is handling the request.
  const url = (req as { originalUrl?: string }).originalUrl ?? req.url ?? '';
  const path = url.split('?')[0] ?? '';
  return PROBE.test(path) ? 'silent' : 'info';
}
