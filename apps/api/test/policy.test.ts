import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canDelete, canEdit, canReview, visibilityOf, type Actor } from '../src/policy/index.js';
import { ACTORS, DEPARTMENTS, FIXTURES, fixtureLabel, type ActorKey } from './policy.matrix.js';
import { LISTS, MATRIX } from './policy.matrix.expected.js';
import { describePolicy } from './policy.describe.js';

const ROLE: Record<ActorKey, Actor['role']> = {
  plain: 'USER',
  plainAcme: 'USER',
  authorA: 'AUTHOR',
  authorB: 'AUTHOR',
  authorAcme: 'AUTHOR',
  authorGlobex: 'AUTHOR',
  reviewer: 'REVIEWER',
  reviewerNoGrant: 'REVIEWER',
  admin: 'ADMIN',
};
const GRANTS: Record<ActorKey, string[]> = {
  plain: [],
  plainAcme: ['acme'],
  authorA: [],
  authorB: [],
  authorAcme: ['acme'],
  authorGlobex: ['globex'],
  reviewer: ['acme'],
  reviewerNoGrant: [],
  admin: [],
};
const cells = (key: string) => MATRIX[key]!.split(' ');
const DOC = fileURLToPath(new URL('../../../docs/permissions.md', import.meta.url));

describe('T-34 the pure policy functions agree with what the API was seen to do', () => {
  it('visibility: the policy data says exactly which of the frozen "read" cells are 200', () => {
    for (const f of FIXTURES) {
      cells(`read ${fixtureLabel(f)}`).forEach((cell, i) => {
        const who = ACTORS[i]!;
        const v = visibilityOf({ id: who, role: ROLE[who] });
        const granted =
          v.everyDepartment ||
          f.dept === 'none' ||
          (f.dept !== 'gone' && GRANTS[who].includes(f.dept));
        const statusOk =
          v.statuses === 'all' ||
          f.status === 'APPROVED' ||
          (v.statuses === 'approved-or-own' && f.author === who);
        const visible = f.dept !== 'gone' && granted && statusOk;
        expect(cell === '200', `${who} reads ${fixtureLabel(f)}`).toBe(visible);
      });
    }
  });

  it.each([
    ['edit', canEdit, '200'],
    ['review', canReview, '200'],
    ['delete', canDelete, '204'],
  ] as const)(
    '%s: invisible is 404; visible follows the policy function (403 / 409 / success)',
    (action, rule, success) => {
      for (const f of FIXTURES) {
        const read = cells(`read ${fixtureLabel(f)}`);
        cells(`${action} ${fixtureLabel(f)}`).forEach((cell, i) => {
          const who = ACTORS[i]!;
          const label = `${who} ${action} ${fixtureLabel(f)}`;
          if (read[i] !== '200') return expect(cell, label).toBe('404:NOT_FOUND');
          const denial = rule(
            { id: who, role: ROLE[who] },
            { authorId: f.author, status: f.status },
          );
          expect(cell, label).toBe(denial === null ? success : `${denial.status}:${denial.code}`);
        });
      }
    },
  );

  it('the list a role sees is exactly the questions it can read one by one', () => {
    ACTORS.forEach((who, i) => {
      const readable = FIXTURES.filter((f) => cells(`read ${fixtureLabel(f)}`)[i] === '200').map(
        fixtureLabel,
      );
      expect(LISTS[`list ${who}`]!.split(' | ').filter(Boolean).sort(), who).toEqual(
        readable.sort(),
      );
    });
  });

  it('every department the matrix uses is one the table knows about', () => {
    expect(new Set(FIXTURES.map((f) => f.dept))).toEqual(new Set(DEPARTMENTS));
  });
});

describe('T-34 docs/permissions.md is generated from the policy', () => {
  it('matches the policy (rewrite with UPDATE_MATRIX=1)', () => {
    const now = describePolicy();
    if (process.env.UPDATE_MATRIX === '1') writeFileSync(DOC, now);
    expect(readFileSync(DOC, 'utf8')).toBe(now);
  });
});
