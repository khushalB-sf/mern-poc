/**
 * "The database is the problem right now, and trying again soon may work" as opposed to "the request is wrong" or "we have a bug".
 * The first becomes a 503 with Retry-After (src/http/errors.ts); the other two stay a 4xx or a 500. Prisma and the pg driver
 * report the same situation in different shapes, so this reads what was MEASURED (docs/201/T-41-resilience.md, spike):
 *   - a statement cancelled by statement_timeout: P2010 with driverAdapterError.cause.originalCode 57014
 *   - the database is unreachable: P1001, or P2010 with the message "Can't reach database server"
 *   - a request waited too long for a connection, or the connect never completed: a PLAIN Error from pg, matched by message
 *   - a transaction that ran past its time: P2028
 */
const TRANSIENT_PRISMA_CODES = new Set([
  'P1001', // cannot reach the database server
  'P1002', // reached it, but it timed out
  'P1008', // operation timed out
  'P1017', // the server closed the connection
  'P2024', // timed out getting a connection from the pool
  'P2028', // transaction API error (expired)
]);
// 57014 query_canceled (statement_timeout), 57P01 admin_shutdown, 57P03 cannot_connect_now (starting up), 53300 too_many_connections
const TRANSIENT_SQLSTATES = new Set(['57014', '57P01', '57P03', '53300']);
const TRANSIENT_MESSAGE =
  /timeout exceeded when trying to connect|Connection terminated|ECONNREFUSED|ECONNRESET|Can't reach database server/i;

export function isTransientDbError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; message?: unknown; meta?: unknown };
  if (typeof e.code === 'string' && TRANSIENT_PRISMA_CODES.has(e.code)) return true;
  const cause = (
    e.meta as { driverAdapterError?: { cause?: { originalCode?: unknown } } } | undefined
  )?.driverAdapterError?.cause;
  if (typeof cause?.originalCode === 'string' && TRANSIENT_SQLSTATES.has(cause.originalCode))
    return true;
  return typeof e.message === 'string' && TRANSIENT_MESSAGE.test(e.message);
}
