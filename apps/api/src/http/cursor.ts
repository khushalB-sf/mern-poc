import { z } from 'zod';

/** A cursor is the sort key of the last row on the page, as JSON, base64url-encoded. */
export const encodeCursor = (parts: unknown[]) =>
  Buffer.from(JSON.stringify(parts)).toString('base64url');

const decode = (raw: string): unknown => {
  try {
    return JSON.parse(Buffer.from(raw, 'base64url').toString());
  } catch {
    return null;
  }
};

/** A query-string cursor holding exactly one string and one uuid (e.g. [name, id]). Anything else is a 400. */
export const stringIdCursor = z
  .string()
  .max(400)
  .transform((raw, ctx) => {
    const v = decode(raw);
    const ok =
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === 'string' &&
      typeof v[1] === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v[1]);
    if (!ok) ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
    return ok ? ([v[0], v[1]] as [string, string]) : (['', ''] as [string, string]);
  });

/**
 * Where a question-list page ended: the sort key of its last row. The key is carried INSIDE the cursor
 * (never looked up by id), so the server cannot be asked "does this row exist?" (SEC-04).
 *   at    the row's created_at as the database wrote it, to the MICROSECOND (a JS Date would cut it to ms)
 *   id    the row's id, the tie-breaker
 *   rank  only for keyword searches: ts_rank as float4 text, the primary sort key
 */
export interface QuestionCursor {
  at: string;
  id: string;
  rank?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Exactly what `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` produces.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
// ts_rank is a non-negative float4: "0.0607927", "1", "1e-05". No NaN, no sign, nothing Postgres would reject.
const RANK = /^\d+(\.\d+)?(e[+-]?\d+)?$/i;

/** Wire format is the same base64url JSON array the admin lists use: [at, id] or [rank, at, id]. */
export const encodeQuestionCursor = (c: QuestionCursor) =>
  encodeCursor(c.rank === undefined ? [c.at, c.id] : [c.rank, c.at, c.id]);

/**
 * Query-string cursor for the question list. Every part is checked against a strict pattern BEFORE it can
 * reach a SQL cast: a hostile or stale cursor must be a clean 400, never a database error.
 */
export const questionCursor = z
  .string()
  .max(400)
  .transform((raw, ctx): QuestionCursor => {
    const v = decode(raw);
    const bad = (): QuestionCursor => {
      ctx.addIssue({ code: 'custom', message: 'Invalid cursor' });
      return { at: '', id: '' };
    };
    if (!Array.isArray(v) || !v.every((p) => typeof p === 'string')) return bad();
    if (v.length === 2) {
      const [at, id] = v as [string, string];
      return INSTANT.test(at) && UUID.test(id) ? { at, id } : bad();
    }
    if (v.length === 3) {
      const [rank, at, id] = v as [string, string, string];
      return RANK.test(rank) && INSTANT.test(at) && UUID.test(id) ? { rank, at, id } : bad();
    }
    return bad();
  });
