/**
 * The threat model (docs/06-security-review.md) is only worth reading if its evidence is real. A path in that file that no
 * longer exists means a mitigation was moved or deleted and the document still claims it: fail, so the document is updated
 * in the same pull request as the code.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const doc = readFileSync(resolve(root, 'docs/06-security-review.md'), 'utf8');

/** A repo path written in backticks: under a known top-level folder, or one of the root files we name. */
const REPO_PATH =
  /^((apps|docs|scripts|deploy|\.github)\/[\w./-]+|compose\.yaml|eslint\.config\.js)$/;

export const citedPaths = (text: string) =>
  [...new Set([...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!))].filter((t) =>
    REPO_PATH.test(t),
  );

describe('docs/06-security-review.md names only files that exist', () => {
  it('has paths to check (the filter is not silently matching nothing)', () => {
    expect(citedPaths(doc).length).toBeGreaterThan(20);
  });

  it('every cited path exists', () => {
    const missing = citedPaths(doc).filter((p) => !existsSync(resolve(root, p)));
    expect(missing).toEqual([]);
  });

  it('the checker itself bites: a made-up path is reported', () => {
    const fake = 'see `apps/api/src/does-not-exist.ts`';
    expect(citedPaths(fake).filter((p) => !existsSync(resolve(root, p)))).toEqual([
      'apps/api/src/does-not-exist.ts',
    ]);
  });
});

describe('the threat model walks every trust boundary', () => {
  const boundaries = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8'];

  it('has a STRIDE table for each of B1 to B8, with at least one threat row and a status on every row', () => {
    for (const b of boundaries) {
      const start = doc.indexOf(`\n**${b} `);
      expect(start, `${b} section`).toBeGreaterThan(-1);
      const next = doc.indexOf('\n**B', start + 1);
      const end = next === -1 ? doc.indexOf('\n### The residual risks', start) : next;
      const rows = doc
        .slice(start, end)
        .split('\n')
        .filter(
          (l) =>
            /^\| (S|T|R|I|D|E|S, E)? ?\|/.test(l) &&
            !l.includes('---') &&
            !l.includes('| Threat |'),
        );
      expect(rows.length, `${b} threat rows`).toBeGreaterThan(0);
      for (const row of rows) {
        const cells = row.split('|').slice(1, -1);
        expect(cells.length, `${b}: ${row.slice(0, 60)}`).toBe(4);
        expect(cells[3]!.trim(), `${b}: status of ${row.slice(0, 60)}`).not.toBe('');
      }
    }
  });
});
