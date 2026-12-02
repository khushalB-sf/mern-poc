import type { QuestionStatus } from '../../shared/api/types';

/** Filter state lives in the URL, so a filtered view can be shared, bookmarked and reached with Back. */
export const PAGE_SIZE = 20;

export const STATUSES: readonly QuestionStatus[] = ['PENDING', 'APPROVED', 'REJECTED'];

export interface Filters {
  q: string;
  /** "category:value" entries, same format the API takes. */
  tags: string[];
  departmentId: string;
  /** Review status; '' = any. Read-only users only ever see approved questions, so they get no control. */
  status: QuestionStatus | '';
  /** Only the questions you wrote. */
  mine: boolean;
  /**
   * Where this page starts: the API's `page.nextCursor` from the page before. '' is the first page. It lives in the URL
   * (so a page can be shared), but it is opaque: never built or edited here, only passed back.
   */
  cursor: string;
}

export const EMPTY_FILTERS: Filters = {
  q: '',
  tags: [],
  departmentId: '',
  status: '',
  mine: false,
  cursor: '',
};

export function parseFilters(sp: URLSearchParams): Filters {
  const status = sp.get('status') as QuestionStatus;
  return {
    q: sp.get('q') ?? '',
    tags: (sp.get('tags') ?? '').split(',').filter(Boolean).sort(),
    // `clientId` is the old name of this parameter (T-32). The API no longer accepts it, but a URL is a promise to a person
    // (a bookmark outlives every bundle), so the page still reads it and rewrites it as `departmentId`.
    departmentId: sp.get('departmentId') ?? sp.get('clientId') ?? '',
    status: STATUSES.includes(status) ? status : '',
    mine: sp.get('mine') === 'true',
    cursor: sp.get('cursor') ?? '',
  };
}

/** Defaults are omitted so the clean list view has a clean URL. */
export function toSearchParams(f: Filters): URLSearchParams {
  const sp = new URLSearchParams();
  if (f.q) sp.set('q', f.q);
  if (f.tags.length) sp.set('tags', [...f.tags].sort().join(','));
  if (f.departmentId) sp.set('departmentId', f.departmentId);
  if (f.status) sp.set('status', f.status);
  if (f.mine) sp.set('mine', 'true');
  if (f.cursor) sp.set('cursor', f.cursor);
  return sp;
}

export function toApiQuery(f: Filters): string {
  const sp = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (f.cursor) sp.set('cursor', f.cursor);
  if (f.q.trim()) sp.set('q', f.q.trim());
  if (f.tags.length) sp.set('tags', [...f.tags].sort().join(','));
  if (f.departmentId) sp.set('departmentId', f.departmentId);
  if (f.status) sp.set('status', f.status);
  if (f.mine) sp.set('mine', 'true');
  return sp.toString();
}

export const activeFilterCount = (f: Filters) =>
  f.tags.length + (f.departmentId ? 1 : 0) + (f.status ? 1 : 0) + (f.mine ? 1 : 0);
export const hasAnyFilter = (f: Filters) => activeFilterCount(f) > 0 || f.q.trim() !== '';

/** Toggle one "category:value" tag; always returns to the first page because the result set changed. */
export function toggleTag(f: Filters, tag: string): Filters {
  const tags = f.tags.includes(tag) ? f.tags.filter((t) => t !== tag) : [...f.tags, tag];
  return { ...f, tags: tags.sort(), cursor: '' };
}
