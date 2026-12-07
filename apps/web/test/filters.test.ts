import { describe, expect, it } from 'vitest';
import {
  EMPTY_FILTERS,
  PAGE_SIZE,
  activeFilterCount,
  hasAnyFilter,
  parseFilters,
  toApiQuery,
  toSearchParams,
  toggleTag,
} from '../src/features/questions/filters';

describe('filters <-> URL', () => {
  it('parses a full URL', () => {
    const f = parseFilters(
      new URLSearchParams(
        'q=hooks&tags=technology:react,seniority:senior&departmentId=c1&cursor=abc_-123',
      ),
    );
    expect(f).toEqual({
      q: 'hooks',
      tags: ['seniority:senior', 'technology:react'],
      departmentId: 'c1',
      status: '',
      mine: false,
      cursor: 'abc_-123',
    });
  });

  it('carries a valid review status and drops an unknown one', () => {
    expect(parseFilters(new URLSearchParams('status=PENDING')).status).toBe('PENDING');
    expect(parseFilters(new URLSearchParams('status=BOGUS')).status).toBe('');
    expect(toSearchParams({ ...EMPTY_FILTERS, status: 'REJECTED' }).get('status')).toBe('REJECTED');
    expect(
      new URLSearchParams(toApiQuery({ ...EMPTY_FILTERS, status: 'PENDING' })).get('status'),
    ).toBe('PENDING');
    expect(new URLSearchParams(toApiQuery(EMPTY_FILTERS)).has('status')).toBe(false);
  });

  it('uses safe defaults for an empty or hostile URL', () => {
    expect(parseFilters(new URLSearchParams(''))).toEqual(EMPTY_FILTERS);
    // The old numbered-page URL no longer means anything: it is ignored, not misread (first page).
    for (const stale of ['?page=3', '?page=0', '?page=abc']) {
      expect(parseFilters(new URLSearchParams(stale)).cursor).toBe('');
    }
    expect(parseFilters(new URLSearchParams('tags=,,')).tags).toEqual([]);
  });

  it('round-trips, and omits defaults so the clean view has a clean URL', () => {
    expect(toSearchParams(EMPTY_FILTERS).toString()).toBe('');
    const f = {
      q: 'a b',
      tags: ['type:coding', 'technology:go'],
      departmentId: 'c1',
      status: 'APPROVED' as const,
      mine: true,
      cursor: 'eyJ4IjoxfQ',
    };
    expect(parseFilters(toSearchParams(f))).toEqual({
      ...f,
      tags: ['technology:go', 'type:coding'],
    });
  });

  it('builds the API query with the limit and the cursor, and never an offset', () => {
    const sp = new URLSearchParams(
      toApiQuery({
        ...EMPTY_FILTERS,
        q: '  closure ',
        tags: ['technology:react'],
        cursor: 'next-page-token',
      }),
    );
    expect(sp.get('limit')).toBe(String(PAGE_SIZE));
    expect(sp.get('cursor')).toBe('next-page-token');
    expect(sp.has('offset')).toBe(false); // offset is deprecated, and sending both is a 400
    expect(sp.get('q')).toBe('closure'); // trimmed
    expect(sp.get('tags')).toBe('technology:react');
    expect(new URLSearchParams(toApiQuery(EMPTY_FILTERS)).has('q')).toBe(false);
  });

  it('the first page sends no cursor at all', () => {
    expect(new URLSearchParams(toApiQuery(EMPTY_FILTERS)).has('cursor')).toBe(false);
  });

  it('toggling a tag adds/removes it and returns to the first page', () => {
    const on = toggleTag({ ...EMPTY_FILTERS, cursor: 'somewhere-deep' }, 'technology:react');
    expect(on).toMatchObject({ tags: ['technology:react'], cursor: '' });
    expect(toggleTag(on, 'technology:react').tags).toEqual([]);
  });

  it('counts active filters (the keyword is not a filter)', () => {
    expect(
      activeFilterCount({
        ...EMPTY_FILTERS,
        q: 'x',
        tags: ['a:b', 'c:d'],
        departmentId: 'c1',
        status: 'PENDING',
      }),
    ).toBe(4);
    expect(hasAnyFilter({ ...EMPTY_FILTERS, q: 'x' })).toBe(true);
    expect(hasAnyFilter(EMPTY_FILTERS)).toBe(false);
  });
});

describe('links made before the client -> department rename (T-32)', () => {
  it('still filters by department when the address says ?clientId=, and rewrites it as departmentId', () => {
    const f = parseFilters(new URLSearchParams('clientId=c1&tags=technology:react'));
    expect(f.departmentId).toBe('c1');
    // The list sends the new name to the API and writes the new name to the address bar.
    expect(toApiQuery(f)).toContain('departmentId=c1');
    expect(toApiQuery(f)).not.toContain('clientId');
    expect(toSearchParams(f).get('departmentId')).toBe('c1');
    expect(toSearchParams(f).has('clientId')).toBe(false);
  });

  it('prefers the new name when a link has both', () => {
    expect(parseFilters(new URLSearchParams('departmentId=new&clientId=old')).departmentId).toBe(
      'new',
    );
  });
});

describe('the "my questions" filter', () => {
  it('lives in the URL as mine=true and round-trips', () => {
    const f = parseFilters(new URLSearchParams('mine=true&q=cache'));
    expect(f.mine).toBe(true);
    expect(toSearchParams(f).toString()).toBe('q=cache&mine=true');
    expect(parseFilters(new URLSearchParams('')).mine).toBe(false);
    expect(parseFilters(new URLSearchParams('mine=yes')).mine).toBe(false); // only "true" counts
    expect(toSearchParams({ ...EMPTY_FILTERS }).toString()).toBe(''); // off by default: clean URL
  });

  it('is sent to the API only when on', () => {
    expect(toApiQuery({ ...EMPTY_FILTERS, mine: true })).toContain('mine=true');
    expect(toApiQuery(EMPTY_FILTERS)).not.toContain('mine');
  });
});
