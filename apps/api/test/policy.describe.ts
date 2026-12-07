/** Renders the policy as a Markdown page, by CALLING the policy. The page cannot say anything the code does not do. */
import {
  KEY_ROUTES,
  KEY_SCOPES,
  ROLE_GATES,
  canDelete,
  canEdit,
  canReview,
  createdApproved,
  editNeedsReview,
  reviewQueue,
  visibilityOf,
  type Actor,
  type Denial,
} from '../src/policy/index.js';
import { ROUTE_ACCESS } from '../src/policy/routes.js';

const ROLES = ['USER', 'AUTHOR', 'REVIEWER', 'ADMIN'] as const;
const STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
const ME = 'me';
const verdict = (d: Denial) =>
  d === null ? 'allow' : d.code === 'FORBIDDEN' ? '403' : `${d.status} ${d.code}`;

export function describePolicy(): string {
  const out: string[] = [
    '# Permissions: who may do what',
    '',
    '> **Generated** from `apps/api/src/policy/index.ts` by `apps/api/test/policy.describe.ts` (run the API tests with `UPDATE_MATRIX=1` to rewrite it).',
    '> A test fails if this page is out of date, so a change to a rule is always a visible change to this file in the pull request.',
    '> The rules are frozen against what the API did before they were centralised in `apps/api/test/policy.matrix.expected.ts`.',
    '',
    'Order of every check: **visible? (no: 404) → role or owner (no: 403) → state (no: 409)**. An invisible question is answered exactly like a missing one.',
    '',
    '## What each role may read',
    '',
    '| Role | Departments | Statuses |',
    '|---|---|---|',
    ...ROLES.map((role) => {
      const v = visibilityOf({ id: ME, role });
      const st = {
        all: 'every status',
        approved: 'approved only',
        'approved-or-own': 'approved, plus their own at any status',
      }[v.statuses];
      return `| ${role} | ${v.everyDepartment ? 'all' : 'only those they are granted (and questions with no department)'} | ${st} |`;
    }),
    '',
    'A soft-deleted question, or one in a soft-deleted department, is invisible to **everyone**, admins included.',
    '',
    '## Gates that need no row (decided before the handler runs)',
    '',
    '| Gate | Roles |',
    '|---|---|',
    ...Object.entries(ROLE_GATES).map(([g, roles]) => `| \`${g}\` | ${roles.join(', ')} |`),
    '',
    '## Actions on a question you can already see',
    '',
    '`own` = the question is yours; `other` = someone else wrote it.',
    '',
  ];
  for (const action of ['edit', 'review', 'delete'] as const) {
    out.push(
      `### ${action}`,
      '',
      `| Role | ${['own', 'other'].flatMap((w) => STATUSES.map((s) => `${w} ${s.toLowerCase()}`)).join(' | ')} |`,
    );
    out.push(`|---|${'---|'.repeat(6)}`);
    for (const role of ROLES) {
      const actor: Actor = { id: ME, role };
      const cells = ['own', 'other'].flatMap((w) =>
        STATUSES.map((status) => {
          const facts = { authorId: w === 'own' ? ME : 'someone-else', status };
          return verdict(
            { edit: canEdit, review: canReview, delete: canDelete }[action](actor, facts),
          );
        }),
      );
      out.push(`| ${role} | ${cells.join(' | ')} |`);
    }
    out.push('');
  }
  out.push(
    '## Side effects of a decision',
    '',
    '| Role | A new question starts as | After they edit, the question goes back to review | "To review" counter |',
    '|---|---|---|---|',
    ...ROLES.map((role) => {
      const a: Actor = { id: ME, role };
      const q = {
        none: 'nothing',
        others: 'pending questions written by others',
        all: 'every pending question',
      }[reviewQueue(a)];
      return `| ${role} | ${createdApproved(a) ? 'approved (needs no review)' : 'pending'} | ${editNeedsReview(a) ? 'yes' : 'no'} | ${q} |`;
    }),
    '',
    '## Every route and who may reach it',
    '',
    'Declared in `apps/api/src/policy/routes.ts`. A test fails when a route is missing here, and the sweeps in `policy.sweep.test.ts` run over these classes.',
    '',
    '| Route | Access |',
    '|---|---|',
    ...Object.entries(ROUTE_ACCESS).map(([route, access]) => `| \`${route}\` | ${access} |`),
    '',
    '## API keys (read-only, default-deny)',
    '',
    `A key carries scopes (${KEY_SCOPES.map((s) => `\`${s}\``).join(', ')}) and reaches **only** the endpoints below. Everything else, every write, \`/auth/*\`, \`/admin/*\` and the key routes themselves, answers 403 to a key. On top of that a key never exceeds its owner *right now*: their role, departments and active flag are read on every call.`,
    '',
    '| Endpoint | Scope needed |',
    '|---|---|',
    ...Object.entries(KEY_ROUTES).map(([route, scope]) => `| \`${route}\` | \`${scope}\` |`),
    '',
    '## Not authorization, so not in the policy',
    '',
    'The user module keeps two **data invariants** about the *target* of an admin action: the last active admin cannot be removed, and you cannot change your own role. They are about what the data must look like afterwards, not about what the caller may see.',
    '',
  );
  return out.join('\n');
}
