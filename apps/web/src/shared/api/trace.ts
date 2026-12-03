/**
 * The correlation id (T-39). It is the trace id of a W3C `traceparent` header: `00-<32 hex trace id>-<16 hex span id>-<flags>`.
 * The API logs it on every line of the request and, when telemetry is on, the tracing backend uses the same value, so a person
 * who reads "reference 0af76519…" off the screen can find the request in the logs and in the trace.
 *
 * `crypto.getRandomValues`, not `crypto.randomUUID`: randomUUID exists only on secure origins (https or localhost), and this
 * app is also served over plain http by Docker. An all-zero id is invalid in the spec; it has a 2^-64 chance (span) or 2^-128
 * (trace), so it is fixed by setting the last bit instead of drawing again: no loop, so a random source stuck at zero (a broken
 * polyfill, QA finding F2) cannot freeze the tab.
 */
function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  if (buf.every((b) => b === 0)) buf[bytes - 1] = 1;
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const newTraceId = () => randomHex(16);

/** A header for one HTTP call of the trace: a new span id each time, the same trace id for a retry. */
export const traceparent = (traceId: string) => `00-${traceId}-${randomHex(8)}-01`;
