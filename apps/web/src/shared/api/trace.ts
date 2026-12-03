/**
 * The correlation id (T-39). It is the trace id of a W3C `traceparent` header: `00-<32 hex trace id>-<16 hex span id>-<flags>`.
 * The API logs it on every line of the request and, when telemetry is on, the tracing backend uses the same value, so a person
 * who reads "reference 0af76519…" off the screen can find the request in the logs and in the trace.
 *
 * `crypto.getRandomValues`, not `crypto.randomUUID`: randomUUID exists only on secure origins (https or localhost), and this
 * app is also served over plain http by Docker. An all-zero id is invalid in the spec, so it is drawn again (it never happens
 * in practice; the loop is what keeps the promise).
 */
function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  do crypto.getRandomValues(buf);
  while (buf.every((b) => b === 0));
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const newTraceId = () => randomHex(16);

/** A header for one HTTP call of the trace: a new span id each time, the same trace id for a retry. */
export const traceparent = (traceId: string) => `00-${traceId}-${randomHex(8)}-01`;
