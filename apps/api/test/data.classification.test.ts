/**
 * docs/data-classification.md says where personal data is and how long it is kept. It is only true if it covers every column.
 * Add a column to schema.prisma and this test fails until the document gives it a class, a purpose, a retention and an erasure.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const schema = readFileSync(resolve(root, 'apps/api/prisma/schema.prisma'), 'utf8');
const doc = readFileSync(resolve(root, 'docs/data-classification.md'), 'utf8');

const CLASSES = ['identifier', 'credential', 'linked', 'content', 'none'];
const SCALAR_LIST = /\s(String|Int|Boolean|DateTime|Json|Float|BigInt|Decimal|Bytes)\[\]/;

/** `table.column` for every database column in the schema. A `String[]` is a column; a `Model[]` is the far side of a relation. */
export function schemaColumns(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const body = m[2]!;
    const table = /@@map\("([^"]+)"\)/.exec(body)![1]!;
    for (const line of body.split('\n')) {
      const field = /^\s+(\w+)\s+\S+/.exec(line);
      if (!field || /^\s*\/\//.test(line) || /^\s+@@/.test(line) || line.includes('@relation('))
        continue;
      if (/\[\]/.test(line) && !SCALAR_LIST.test(line)) continue;
      out.push(`${table}.${/@map\("([^"]+)"\)/.exec(line)?.[1] ?? field[1]!}`);
    }
  }
  return out;
}

/** The part of the document the test owns: from its heading to the next one. */
export function columnSection(text: string): string {
  const start = text.indexOf('## Every column in the database');
  const next = text.indexOf('\n## ', start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

export const documentedColumns = (section: string) =>
  [...section.matchAll(/`([a-z_]+\.[a-z_]+)`/g)].map((m) => m[1]!);

describe('docs/data-classification.md covers the schema exactly', () => {
  const section = columnSection(doc);

  it('reads something (the parsers are not silently matching nothing)', () => {
    expect(schemaColumns(schema).length).toBeGreaterThan(70);
    expect(schemaColumns(schema)).toContain('api_key.scopes'); // a String[] is a column
    expect(schemaColumns(schema)).not.toContain('app_user.grants'); // a relation is not
    expect(documentedColumns(section).length).toBeGreaterThan(70);
  });

  it('every column of the schema has a row', () => {
    const documented = new Set(documentedColumns(section));
    expect(schemaColumns(schema).filter((c) => !documented.has(c))).toEqual([]);
  });

  it('no row names a column that does not exist, and none is listed twice', () => {
    const real = new Set(schemaColumns(schema));
    const names = documentedColumns(section);
    expect(names.filter((c) => !real.has(c))).toEqual([]);
    expect(names.filter((c, i) => names.indexOf(c) !== i)).toEqual([]);
  });

  it('every row has a known class and fills all five cells', () => {
    const rows = section.split('\n').filter((l) => l.startsWith('| `') && !l.includes('---'));
    expect(rows.length).toBeGreaterThan(15);
    for (const row of rows) {
      const cells = row
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      expect(cells, row.slice(0, 70)).toHaveLength(5);
      expect(CLASSES, `class in: ${row.slice(0, 70)}`).toContain(cells[1]!.replace(/\*/g, ''));
      for (const c of cells) expect(c, row.slice(0, 70)).not.toBe('');
    }
  });

  it('the checker bites: a column missing from a document is reported', () => {
    const without = section.replace(/`app_user\.email`/g, '`app_user.nothing`');
    const documented = new Set(documentedColumns(without));
    expect(schemaColumns(schema).filter((c) => !documented.has(c))).toContain('app_user.email');
  });
});
