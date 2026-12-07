/**
 * The permission matrix: who may do what to which question, observed through the real HTTP stack.
 *
 * T-34 wrote this BEFORE the rules were moved into one policy. The committed table
 * (`policy.matrix.expected.ts`) is what the old, scattered code did. The refactor had to leave it unchanged.
 *
 * The CASES come from the dimensions below (roles, states, actions). The EXPECTATIONS are never computed
 * from the policy: if they were, editing a policy cell would change the code and the test together and
 * nothing would fail. A new role, state or action creates cases that have no entry in the table, and the
 * test fails on those until a person writes the expectation down.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';
import type { Db } from '../src/db/prisma.js';
import { addQuestion, cookieFor, type World } from './helpers.js';

export const ACTORS = [
  'plain', // USER, no grants
  'plainAcme', // USER, Acme
  'authorA', // AUTHOR, no grants
  'authorB', // AUTHOR, no grants (the "someone else" author)
  'authorAcme', // AUTHOR, Acme
  'authorGlobex', // AUTHOR, Globex
  'reviewer', // REVIEWER, Acme
  'reviewerNoGrant', // REVIEWER, no grants
  'admin', // ADMIN
] as const;
export type ActorKey = (typeof ACTORS)[number];

export const STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export const DEPARTMENTS = ['none', 'acme', 'globex', 'gone'] as const; // 'gone' = a soft-deleted department
export const AUTHORS = ['authorAcme', 'authorB', 'reviewer', 'admin'] as const;

export const ACTIONS = ['read', 'history', 'edit', 'delete', 'review'] as const;
export type Action = (typeof ACTIONS)[number];

export type Fixture = {
  author: (typeof AUTHORS)[number];
  dept: (typeof DEPARTMENTS)[number];
  status: (typeof STATUSES)[number];
};
export const fixtureLabel = (f: Fixture) => `${f.author}/${f.dept}/${f.status}`;

/** Every combination, minus the ones that cannot exist (an admin or a reviewer authoring in every department adds nothing). */
export const FIXTURES: Fixture[] = AUTHORS.flatMap((author) =>
  DEPARTMENTS.flatMap((dept) => STATUSES.map((status) => ({ author, dept, status }))),
).filter((f) => f.author === 'authorAcme' || f.author === 'authorB' || f.dept !== 'gone');

/** Text that no earlier text resembles (the duplicate check compares trigrams, so a changed suffix is not enough). */
const unique = (prefix: string) => `${prefix} ${randomUUID().replaceAll('-', ' ')}`;

export type Matrix = Record<string, string>;

/** One request, as the table records it: the status, plus the error code when there is one. */
const outcome = (res: { status: number; body: { error?: { code?: string } } }) =>
  res.body?.error?.code ? `${res.status}:${res.body.error.code}` : String(res.status);

export async function runMatrix(app: Express, db: Db, world: World): Promise<Matrix> {
  const out: Matrix = {};
  const gone = await db.department.create({ data: { name: 'Gone', deletedAt: new Date() } });
  const dept = {
    none: null,
    acme: world.acme.id,
    globex: world.globex.id,
    gone: gone.id,
  } as const;
  const as = (who: ActorKey) => cookieFor(world.users[who].id);

  for (const f of FIXTURES) {
    for (const action of ACTIONS) {
      const cells: string[] = [];
      for (const who of ACTORS) {
        // A fresh row per request: writes change state, and the next actor must see the same starting point.
        const q = await addQuestion(db, world, {
          text: `${fixtureLabel(f)} ${action} ${who}`,
          authorId: world.users[f.author].id,
          departmentId: dept[f.dept],
          status: f.status,
        });
        const call = (r: request.Test) => r.set('Cookie', as(who));
        const res = await {
          read: () => call(request(app).get(`/api/questions/${q.id}`)),
          history: () => call(request(app).get(`/api/questions/${q.id}/history`)),
          edit: () =>
            call(
              // Random per case: the duplicate check is fuzzy (trigram similarity), so "…authorA" and "…authorB" would collide.
              request(app)
                .patch(`/api/questions/${q.id}`)
                .send({ text: unique('edited') }),
            ),
          delete: () => call(request(app).delete(`/api/questions/${q.id}`)),
          review: () =>
            call(request(app).post(`/api/questions/${q.id}/review`).send({ decision: 'APPROVED' })),
        }[action]();
        cells.push(outcome(res));
      }
      out[`${action} ${fixtureLabel(f)}`] = cells.join(' ');
    }
  }

  // Creating: role first, then the department (ungranted looks like nonexistent).
  for (const d of ['none', 'acme', 'globex', 'gone', 'missing'] as const) {
    const cells: string[] = [];
    for (const who of ACTORS) {
      const departmentId =
        d === 'none'
          ? undefined
          : d === 'missing'
            ? '99999999-9999-4999-8999-999999999999'
            : dept[d];
      const res = await request(app)
        .post('/api/questions')
        .set('Cookie', as(who))
        .send({ text: unique('created'), departmentId });
      cells.push(outcome(res));
    }
    out[`create in ${d}`] = cells.join(' ');
  }
  return out;
}

/** What each actor sees in lists, counters and pickers (these are not one-row questions, so they get their own entries). */
export async function runLists(app: Express, db: Db, world: World): Promise<Matrix> {
  const out: Matrix = {};
  const gone = await db.department.create({
    data: { name: 'Gone (lists)', deletedAt: new Date() },
  });
  const dept = { none: null, acme: world.acme.id, globex: world.globex.id, gone: gone.id } as const;
  const ids = new Map<string, string>();
  for (const f of FIXTURES) {
    const q = await addQuestion(db, world, {
      text: fixtureLabel(f),
      authorId: world.users[f.author].id,
      departmentId: dept[f.dept],
      status: f.status,
    });
    ids.set(q.id, fixtureLabel(f));
  }
  for (const who of ACTORS) {
    const cookie = cookieFor(world.users[who].id);
    const list = await request(app).get('/api/questions?limit=50').set('Cookie', cookie);
    const labels: string[] = [];
    let cursor: string | null = list.body.page.nextCursor;
    labels.push(...list.body.items.map((i: { id: string }) => ids.get(i.id)!));
    while (cursor) {
      const next = await request(app)
        .get(`/api/questions?limit=50&cursor=${cursor}`)
        .set('Cookie', cookie);
      labels.push(...next.body.items.map((i: { id: string }) => ids.get(i.id)!));
      cursor = next.body.page.nextCursor;
    }
    out[`list ${who}`] = labels.sort().join(' | ');

    const summary = await request(app).get('/api/questions/summary').set('Cookie', cookie);
    out[`summary ${who}`] = JSON.stringify(summary.body);

    const deps = await request(app).get('/api/departments').set('Cookie', cookie);
    out[`departments ${who}`] = (deps.body.items ?? deps.body.departments ?? deps.body)
      .map((d: { name: string }) => d.name)
      .sort()
      .join(' | ');

    const tags = await request(app).get('/api/tags?for=filter').set('Cookie', cookie);
    const tech = (tags.body.categories ?? tags.body.items ?? tags.body).find(
      (c: { slug: string }) => c.slug === 'technology',
    );
    out[`technology filter ${who}`] = tech.tags
      .map((t: { value: string }) => t.value)
      .sort()
      .join(' | ');
  }
  return out;
}
