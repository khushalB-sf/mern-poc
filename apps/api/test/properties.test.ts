/** Property tests: the pure helpers hold for thousands of generated inputs, not just the ones someone thought of. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { csvCell } from '../src/http/csv.js';
import { freeValue, keyOf, slugOf } from '../src/modules/admin/technologies.js';
import {
  encodeCursor,
  encodeQuestionCursor,
  questionCursor,
  stringIdCursor,
} from '../src/http/cursor.js';
import { signAccess, verifyAccess } from '../src/modules/auth/tokens.js';

const text = fc.string({ unit: 'binary', maxLength: 60 });

describe('csvCell', () => {
  const unquote = (cell: string) => cell.slice(1, -1).replace(/""/g, '"');

  it('is always one quoted cell whose quotes are all doubled', () => {
    fc.assert(
      fc.property(text, (s) => {
        const cell = csvCell(s);
        expect(cell.startsWith('"') && cell.endsWith('"')).toBe(true);
        expect(cell.slice(1, -1).replace(/""/g, '')).not.toContain('"');
      }),
    );
  });

  it('never lets a spreadsheet read user text as a formula', () => {
    fc.assert(
      fc.property(text, (s) => {
        expect(unquote(csvCell(s))).not.toMatch(/^[=+\-@\t\r]/);
      }),
    );
  });

  it('keeps the text itself, apart from the one guarding apostrophe', () => {
    fc.assert(
      fc.property(text, (s) => {
        const back = unquote(csvCell(s));
        expect(back === s || back === `'${s}`).toBe(true);
      }),
    );
  });
});

describe('keyOf (duplicate technology names)', () => {
  it('is idempotent', () => {
    fc.assert(
      fc.property(text, (s) => {
        expect(keyOf(keyOf(s))).toBe(keyOf(s));
      }),
    );
  });

  it('ignores case and the separators space . - _ (so "Next.js" and "next js" are the same name)', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,12}$/),
        fc.constantFrom(' ', '.', '-', '_'),
        (word, sep) => {
          const split = [...word].join(sep);
          expect(keyOf(split.toUpperCase())).toBe(keyOf(word));
        },
      ),
    );
  });
});

describe('slugOf (stored technology value)', () => {
  it('is always a non-empty lowercase ascii slug safe for the tag grammar', () => {
    fc.assert(
      fc.property(text, (s) => {
        expect(slugOf(s)).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      }),
    );
  });

  it('is deterministic', () => {
    fc.assert(
      fc.property(text, (s) => {
        expect(slugOf(s)).toBe(slugOf(s));
      }),
    );
  });
});

describe('freeValue', () => {
  it('returns a value that is not taken, and the base itself when it is free', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 6 }), { maxLength: 20 }),
        fc.string({ maxLength: 6 }),
        (taken, base) => {
          const set = new Set(taken);
          const v = freeValue(base, set);
          expect(set.has(v)).toBe(false);
          if (!set.has(base)) expect(v).toBe(base);
        },
      ),
    );
  });
});

describe('paging cursors', () => {
  const parse = (raw: string) => stringIdCursor.safeParse(raw);

  it('a [name, uuid] cursor survives the round trip exactly', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), fc.uuid(), (name, id) => {
        const r = parse(encodeCursor([name, id]));
        expect(r.success && r.data).toEqual([name, id]);
      }),
    );
  });

  it('anything that is not exactly [string, uuid] is refused', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        fc.pre(
          !(
            Array.isArray(v) &&
            v.length === 2 &&
            typeof v[0] === 'string' &&
            typeof v[1] === 'string' &&
            /^[0-9a-f-]{36}$/i.test(v[1])
          ),
        );
        expect(parse(encodeCursor([v])).success).toBe(false);
        expect(parse(Buffer.from(JSON.stringify(v)).toString('base64url')).success).toBe(false);
      }),
    );
  });

  it('random text is never accepted and never throws', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (raw) => {
        expect(parse(raw).success).toBe(false);
      }),
    );
  });
});

describe('access tokens', () => {
  const secret = 'x'.repeat(40);

  it('carry exactly the user and session they were issued for', () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), (userId, sid) => {
        expect(verifyAccess(secret, signAccess(secret, userId, sid))).toMatchObject({
          userId,
          sid,
        });
      }),
    );
  });

  it('are refused under another secret and when any character is changed', () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), fc.nat(), (userId, sid, at) => {
        const token = signAccess(secret, userId, sid);
        expect(verifyAccess('y'.repeat(40), token)).toBeNull();
        const i = at % token.length;
        const tampered = token.slice(0, i) + (token[i] === 'A' ? 'B' : 'A') + token.slice(i + 1);
        expect(verifyAccess(secret, tampered)).toBeNull();
      }),
    );
  });
});

describe('question-list cursor', () => {
  const parse = (raw: string) => questionCursor.safeParse(raw);
  // The exact text Postgres produces for a timestamp and a float4 rank.
  const instant = fc
    .tuple(
      fc.integer({ min: 2000, max: 2100 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 28 }),
      fc.integer({ min: 0, max: 23 }),
      fc.integer({ min: 0, max: 59 }),
      fc.integer({ min: 0, max: 59 }),
      fc.integer({ min: 0, max: 999_999 }),
    )
    .map(([y, mo, d, h, mi, s, us]) => {
      const p = (n: number, w = 2) => String(n).padStart(w, '0');
      return `${y}-${p(mo)}-${p(d)}T${p(h)}:${p(mi)}:${p(s)}.${p(us, 6)}Z`;
    });
  const rank = fc.oneof(
    fc.double({ min: 0, max: 10, noNaN: true }).map((n) => String(Math.fround(n))),
    fc.constantFrom('0', '1', '0.0607927', '1e-05', '1.5e+3'),
  );

  it('survives the round trip exactly, with and without a rank', () => {
    fc.assert(
      fc.property(instant, fc.uuid(), fc.option(rank, { nil: undefined }), (at, id, r) => {
        const cursor = { at, id, ...(r !== undefined && { rank: r }) };
        const parsed = parse(encodeQuestionCursor(cursor));
        expect(parsed.success && parsed.data).toEqual(cursor);
      }),
    );
  });

  it('keeps microseconds: two instants that differ only below a millisecond stay different', () => {
    const a = '2026-02-01T00:00:00.000001Z';
    const b = '2026-02-01T00:00:00.000002Z';
    const id = '11111111-1111-4111-8111-111111111111';
    const at = (c: string) => {
      const r = parse(encodeQuestionCursor({ at: c, id }));
      return r.success ? r.data.at : null;
    };
    expect(at(a)).toBe(a);
    expect(at(b)).toBe(b);
  });

  it('anything that is not [at, id] or [rank, at, id] in the exact formats is refused', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(parse(Buffer.from(JSON.stringify(v)).toString('base64url')).success).toBe(false);
      }),
    );
  });

  it('random text is never accepted and never throws', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (raw) => {
        expect(parse(raw).success).toBe(false);
      }),
    );
  });

  it('a value that would break the SQL cast is refused before it can reach it', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const at = '2026-02-01T00:00:00.000001Z';
    for (const parts of [
      [`${at}'--`, id],
      // Well-formed but IMPOSSIBLE (these match the shape pattern, so only a value check can refuse them).
      ['2026-02-30T00:00:00.000001Z', id],
      ['2026-13-01T00:00:00.000001Z', id],
      ['2026-03-01T25:00:00.000001Z', id],
      ['1e39', at, id],
      ['9'.repeat(60), at, id],
      ['1e-60', at, id],
      ['NaN', at, id],
      ['Infinity', at, id],
      ['-0.5', at, id],
      ['0x10', at, id],
      [' 0.5', at, id],
    ])
      expect(parse(encodeCursor(parts)).success).toBe(false);
  });
});
