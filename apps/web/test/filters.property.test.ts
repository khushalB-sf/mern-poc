/** The question list lives in the URL: whatever filters are chosen must come back unchanged from it. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PAGE_SIZE,
  STATUSES,
  parseFilters,
  toApiQuery,
  toSearchParams,
  type Filters,
} from '../src/features/questions/filters';

const tag = fc.stringMatching(/^[a-z]{1,8}:[a-z0-9-]{1,10}$/);
const filters: fc.Arbitrary<Filters> = fc.record({
  q: fc.string({ maxLength: 40 }),
  tags: fc.uniqueArray(tag, { maxLength: 6 }).map((t) => [...t].sort()),
  departmentId: fc.oneof(fc.constant(''), fc.uuid()),
  status: fc.constantFrom('', ...STATUSES),
  mine: fc.boolean(),
  // Opaque to the browser: any URL-safe text, or '' for the first page.
  cursor: fc.oneof(fc.constant(''), fc.stringMatching(/^[A-Za-z0-9_-]{1,60}$/)),
});

describe('filters <-> URL', () => {
  it('parse(toSearchParams(f)) gives f back, however odd the search text', () => {
    fc.assert(
      fc.property(filters, (f) => {
        const url = toSearchParams(f).toString();
        expect(parseFilters(new URLSearchParams(url))).toEqual(f);
      }),
    );
  });

  it('parsing never throws and always yields a usable state, whatever the URL holds', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (raw) => {
        const f = parseFilters(new URLSearchParams(raw));
        expect(typeof f.cursor).toBe('string');
        expect(['', ...STATUSES]).toContain(f.status);
        expect(f.tags).toEqual([...f.tags].sort());
      }),
    );
  });

  it('the API query pages by the page size and the cursor, and carries only what is set', () => {
    fc.assert(
      fc.property(filters, (f) => {
        const q = new URLSearchParams(toApiQuery(f));
        expect(q.get('limit')).toBe(String(PAGE_SIZE));
        expect(q.has('offset')).toBe(false); // deprecated: never sent, so it can never clash with the cursor
        expect(q.get('cursor')).toBe(f.cursor === '' ? null : f.cursor);
        expect(q.has('departmentId')).toBe(f.departmentId !== '');
        expect(q.has('status')).toBe(f.status !== '');
        expect(q.get('q')).toBe(f.q.trim() === '' ? null : f.q.trim());
      }),
    );
  });
});
