import { SpanStatusCode, trace } from '@opentelemetry/api';

/**
 * Custom spans (T-39): the steps of a request worth seeing on their own (the search, the duplicate check). Built on
 * `@opentelemetry/api` only, which does nothing until an SDK registers itself, so with telemetry off this is a function call.
 *
 * Attributes are numbers and booleans, and that is enforced by the type: a string cannot be passed. Telemetry is a second copy
 * of your data with another audience and another retention, so the rule is counts, flags and lengths, never the search text,
 * the question text, an id or an email. (A test sends canaries through the real export path.)
 *
 * The span ends in `finally`, so a throw cannot leave it open. A failure marks it as an error WITHOUT recording the exception:
 * an exception's message can quote a query or a value.
 */
export type SafeAttributes = Record<string, number | boolean>;

export function withSpan<T>(
  name: string,
  attributes: SafeAttributes,
  work: (add: (more: SafeAttributes) => void) => Promise<T>,
): Promise<T> {
  return trace.getTracer('qb-api').startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await work((more) => span.setAttributes(more));
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}
