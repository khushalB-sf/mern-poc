/**
 * T-39 subtask 5: the answer key of docs/telemetry-exercise.md, checked against the committed capture. If the file is regenerated
 * (`npm run telemetry-exercise -w @qb/api`) the milliseconds change: this test says whether the story the page tells is still true,
 * and the numbers on the page have to be updated together with the file. No database and no SDK: it reads two files.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = resolve(import.meta.dirname, '../../../docs/telemetry');

/** A small RFC 4180 reader (quoted cells may hold commas, quotes and newlines). */
interface Row {
  itemType: string;
  name: string;
  operation_Id: string;
  id: string;
  operation_ParentId: string;
  duration_ms: string;
  type: string;
  data: string;
  customDimensions: string;
}
function parseCsv(text: string): Row[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  const [header, ...body] = rows;
  return body.map((r) =>
    Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ''])),
  ) as unknown as Row[];
}

const rows = parseCsv(readFileSync(resolve(DIR, 'exercise-spans.csv'), 'utf8'));
const meta = JSON.parse(readFileSync(resolve(DIR, 'exercise-meta.json'), 'utf8')) as {
  reportedTraceId: string;
  requests: number;
  broadSearches: number;
  rows: number;
};
const ms = (r: Row) => Number(r.duration_ms);
const requests = rows.filter(
  (r) => r.itemType === 'request' && !r.name.startsWith('GET /api/health'),
);
const attrs = new Map(
  rows
    .filter((r) => r.name === 'questions.search')
    .map((r) => [r.operation_Id, JSON.parse(r.customDimensions) as Record<string, string>]),
);
const group = (total: string) =>
  requests.filter((r) => attrs.get(r.operation_Id)?.['qb.search.total'] === total);
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const statements = (op: string) =>
  rows.filter(
    (r) => r.operation_Id === op && r.type === 'postgresql' && r.name.startsWith('pg.query'),
  );

describe('the capture is what the page says it is', () => {
  it('has the row count in the meta file, every workload request accounted for, and the right mix', () => {
    expect(rows).toHaveLength(meta.rows);
    expect(requests).toHaveLength(meta.requests);
    const byName = Object.fromEntries(
      [...new Set(requests.map((r) => r.name))].map((n) => [
        n,
        requests.filter((r) => r.name === n).length,
      ]),
    );
    expect(byName).toEqual({
      'GET /api/questions': 80,
      'GET /api/questions/:id': 16,
      'GET /api/departments': 16,
      'GET /api/tags': 14,
    });
  });

  it('every request has the browser as parent (the traceparent we sent), every custom span is under a request', () => {
    for (const r of requests)
      expect(r.operation_ParentId, r.operation_Id).toMatch(/^[0-9a-f]{16}$/);
    for (const [op] of attrs) {
      const request = requests.find((r) => r.operation_Id === op)!;
      const span = rows.find((r) => r.operation_Id === op && r.name === 'questions.search')!;
      expect(span.operation_ParentId).toBe(request.id);
    }
  });

  it('no search text is anywhere in the file (counts and flags only)', () => {
    const text = readFileSync(resolve(DIR, 'exercise-spans.csv'), 'utf8');
    expect(text).not.toContain('topic17');
    expect(text).not.toContain('topic101');
    // The SQL in `data` has placeholders, never values: the keyword the workload searched for is not in the file as a value.
    expect(text).not.toMatch(/websearch_to_tsquery\('english', '/);
  });
});

describe('the answer key', () => {
  const broad = group('20000');
  const narrow = group('400');
  const lists = group('100000');

  it('Q2: three groups of the same route, in the sizes the page gives', () => {
    expect([broad.length, narrow.length, lists.length]).toEqual([6, 45, 29]);
    expect(broad.length).toBe(meta.broadSearches);
  });

  it('Q2: the six SLOWEST requests of the whole file are the broad keyword searches', () => {
    const slowest = [...requests]
      .sort((a, b) => ms(b) - ms(a))
      .slice(0, 6)
      .map((r) => r.operation_Id);
    expect(new Set(slowest)).toEqual(new Set(broad.map((r) => r.operation_Id)));
  });

  it('Q2: broad searches are several times slower than narrow ones, and plain lists sit in between', () => {
    expect(avg(broad.map(ms))).toBeGreaterThan(4 * avg(narrow.map(ms)));
    expect(avg(lists.map(ms))).toBeGreaterThan(avg(narrow.map(ms)));
    expect(avg(lists.map(ms))).toBeLessThan(avg(broad.map(ms)) / 2);
  });

  it('Q3/Q4: in every broad search the longest statement is the ranking query, and it is at least 90% of the request', () => {
    for (const r of broad) {
      const longest = statements(r.operation_Id).sort((a, b) => ms(b) - ms(a))[0]!;
      expect(longest.name, r.operation_Id).toMatch(/^pg\.query:WITH/);
      expect(longest.data).toContain('WITH hits AS MATERIALIZED');
      expect(ms(longest) / ms(r), r.operation_Id).toBeGreaterThanOrEqual(0.9);
    }
  });

  it('Q3: the trace the user quoted is one of the broad searches, and its statements nest under questions.search', () => {
    const quoted = broad.find((r) => r.operation_Id === meta.reportedTraceId);
    expect(quoted, 'the reported trace id is a broad search').toBeTruthy();
    const search = rows.find(
      (r) => r.operation_Id === meta.reportedTraceId && r.name === 'questions.search',
    )!;
    const ranking = statements(meta.reportedTraceId).find((r) =>
      r.name.startsWith('pg.query:WITH'),
    )!;
    expect(ranking.operation_ParentId).toBe(search.id);
  });
});
