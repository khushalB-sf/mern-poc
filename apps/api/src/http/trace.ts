import { randomBytes } from 'node:crypto';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import type { RequestHandler } from 'express';

/**
 * The correlation id (T-39) is the trace id of a W3C `traceparent` header: `00-<32 hex>-<16 hex>-<2 hex flags>`.
 *
 * What it is NOT: the request id. `X-Request-Id` is made here, by the server, and never taken from the client (a client-chosen
 * id could forge log lines; tests pin that). The trace id is a second, separate label: it comes from outside, so it is checked to
 * the letter of the spec, it can only be 32 hex characters when it reaches a log line, and a header that fails the check is simply
 * replaced by a fresh id. It never causes a rejection, and the raw header is never logged or echoed.
 *
 * Only version `00` is accepted: the spec lets later versions add fields, and a parser that guesses at them is how a header
 * becomes a way to smuggle text into a log.
 */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const ALL_ZERO = /^0+$/; // invalid by the spec for both ids

export function parseTraceparent(header: unknown): { traceId: string; spanId: string } | null {
  if (typeof header !== 'string') return null;
  const m = TRACEPARENT.exec(header);
  if (!m) return null;
  const [, traceId, spanId] = m as unknown as [string, string, string];
  return ALL_ZERO.test(traceId) || ALL_ZERO.test(spanId) ? null : { traceId, spanId };
}

export const newTraceId = () => randomBytes(16).toString('hex');

/**
 * Gives the request a trace id, puts it on every log line of the request and in an `X-Trace-Id` response header (for callers
 * that never sent one, such as a script). Mount it right after the request logger.
 *
 * With telemetry on, the HTTP instrumentation has already made the request's span from the same header (or a fresh trace when
 * the header was missing or invalid), so the id is read from that span: the log line and the backend's operation id are then the
 * same value by construction. With telemetry off there is no span and the header is parsed here. `@opentelemetry/api` is a
 * no-op until an SDK registers itself, which is why importing it costs nothing when telemetry is off.
 */
export const traceContext: RequestHandler = (req, res, next) => {
  const span = trace.getActiveSpan()?.spanContext();
  const traceId =
    span && isSpanContextValid(span)
      ? span.traceId
      : (parseTraceparent(req.headers.traceparent)?.traceId ?? newTraceId());
  res.locals.traceId = traceId;
  res.setHeader('X-Trace-Id', traceId);
  req.log = req.log.child({ traceId });
  next();
};
