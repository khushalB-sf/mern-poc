/**
 * T-30: cursor (keyset) paging of GET /api/questions.
 *
 * The properties that matter, each proven below:
 *   1. Walking page by page with `nextCursor` gives EXACTLY the order of one big request: no row twice, none missing,
 *      even when many rows tie on created_at or on rank, and when rows differ only by microseconds.
 *   2. A row added or removed while you page does not shift the pages after it (offset paging does: shown for contrast).
 *   3. A cursor can never reveal a hidden question (SEC-04): the key is carried in the cursor, never looked up.
 *   4. A hostile or stale cursor is a clean 400, never a database error.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addQuestion,
  buildWorld,
  cookieFor,
  makeApp,
  makeDb,
  resetDb,
  type World,
} from './helpers.js';

const db = makeDb();
// This file makes hundreds of requests as one user: lift the per-minute allowance so it is not what we test.
const { app } = makeApp(db, { RATE_LIMIT_API_PER_MIN: '100000' });
let world: World;

const get = (userId: string, path: string) =>
  request(app).get(path).set('Cookie', cookieFor(userId));
const cursorOf = (parts: unknown[]) => Buffer.from(JSON.stringify(parts)).toString('base64url');
const keyOf = (c: string) => JSON.parse(Buffer.from(c, 'base64url').toString()) as string[];
const UUID0 = '00000000-0000-4000-8000-000000000000';
const AT0 = '2026-03-01T00:00:00.000000Z';

/** created_at to the microsecond: a JS Date cannot hold this, which is exactly why the test needs it. */
const setCreatedAt = (id: string, iso: string) =>
  db.$executeRaw`UPDATE question SET created_at = ${iso}::timestamptz WHERE id = ${id}::uuid`;

/** Follows nextCursor until it is null; returns every id in order and the totals seen. */
async function walk(userId: string, query: string, limit: number) {
  const ids: string[] = [];
  const totals = new Set<number>();
  let cursor: string | null = null;
  for (let pages = 0; pages < 200; pages++) {
    const url: string =
      `/api/questions?${query}&limit=${limit}` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const res: request.Response = await get(userId, url);
    expect(res.status, url).toBe(200);
    ids.push(...res.body.items.map((q: { id: string }) => q.id));
    totals.add(res.body.page.total);
    cursor = res.body.page.nextCursor;
    if (cursor === null) return { ids, totals: [...totals], pages: pages + 1 };
  }
  throw new Error('cursor never ended');
}

const oneShot = async (userId: string, query: string) =>
  (await get(userId, `/api/questions?${query}&limit=50`)).body.items.map(
    (q: { id: string }) => q.id,
  ) as string[];

let restrictedAcmeId: string;

beforeAll(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  const { users, acme } = world;

  // 24 global questions. created_at: groups of 3 share the SAME instant (the id must break the tie), and the
  // last 6 differ only in the microsecond (a millisecond-precision cursor would skip or repeat them).
  const globals = [];
  for (let i = 0; i < 24; i++) {
    globals.push(
      await addQuestion(db, world, {
        text: `Explain the cache invalidation strategy number ${i}`,
        notes: 'cache',
        authorId: users.authorA.id,
        tags: ['technology:react', 'seniority:mid'],
      }),
    );
  }
  for (const [i, q] of globals.entries()) {
    const iso =
      i < 18
        ? `2026-01-01T00:00:${String(Math.floor(i / 3)).padStart(2, '0')}.000000Z`
        : `2026-02-01T00:00:00.00000${i - 17}Z`; // .000001Z ... .000006Z: same millisecond, different microsecond
    await setCreatedAt(q.id, iso);
  }

  // A few questions that mention the keyword more often, so ranks differ as well as tie.
  for (const text of [
    'cache',
    'cache cache',
    'cache layer cache design cache',
    'cache cache cache cache',
  ]) {
    await addQuestion(db, world, {
      text,
      authorId: users.authorA.id,
      tags: ['technology:react', 'seniority:mid'],
    });
  }

  // Rank ties for the keyword search: identical text and notes give identical ts_rank.
  for (let i = 0; i < 8; i++) {
    await addQuestion(db, world, {
      text: 'Tied rank phrase quokka',
      notes: 'same notes',
      authorId: users.authorA.id,
      tags: ['technology:react', 'seniority:mid'],
    });
  }
  // A restricted Acme question sitting in the middle of the global ones (the SEC-04 cursor case).
  restrictedAcmeId = (
    await addQuestion(db, world, {
      text: 'Acme only: how does the zebrafish pipeline deploy?',
      authorId: users.authorAcme.id,
      departmentId: acme.id,
      tags: ['technology:nodejs', 'seniority:senior'],
    })
  ).id;
  await setCreatedAt(restrictedAcmeId, '2026-01-01T00:00:03.000000Z');
});
afterAll(() => db.$disconnect());

describe('walking with nextCursor equals one big request (no duplicate, no gap)', () => {
  it.each([1, 2, 5, 7, 13])(
    'newest first, page size %i, with ties and microsecond-apart rows',
    async (size) => {
      const expected = await oneShot(world.users.admin.id, '');
      const { ids, totals } = await walk(world.users.admin.id, '', size);
      expect(ids).toEqual(expected);
      expect(new Set(ids).size).toBe(ids.length); // no duplicate
      expect(totals).toEqual([expected.length]); // total is the full match count on every page, not "what is left"
    },
  );

  it.each([1, 3, 5])(
    'keyword search (best match first), page size %i, with tied ranks',
    async (size) => {
      const expected = await oneShot(world.users.admin.id, 'q=quokka');
      expect(expected).toHaveLength(8);
      const { ids } = await walk(world.users.admin.id, 'q=quokka', size);
      expect(ids).toEqual(expected);
    },
  );

  it('keyword search across rows whose ranks differ', async () => {
    const expected = await oneShot(world.users.admin.id, 'q=cache');
    expect(expected.length).toBeGreaterThan(20);
    expect((await walk(world.users.admin.id, 'q=cache', 4)).ids).toEqual(expected);
  });

  it('filters compose with the cursor (tag + keyword)', async () => {
    const q = 'q=cache&tags=technology:react';
    expect((await walk(world.users.admin.id, q, 6)).ids).toEqual(
      await oneShot(world.users.admin.id, q),
    );
  });

  it('the last page has nextCursor null, and a page that is exactly full does not invent one', async () => {
    const total = (await oneShot(world.users.admin.id, '')).length;
    const exact = await get(world.users.admin.id, `/api/questions?limit=50`);
    expect(exact.body.page.nextCursor).toBeNull(); // total < 50: one page, nothing after it
    // A limit equal to the total: the limit+1 probe finds nothing extra, so no next cursor.
    const all = await get(world.users.admin.id, `/api/questions?limit=${Math.min(total, 50)}`);
    expect(all.body.page.nextCursor).toBeNull();
    // One short of the total: there IS a next page.
    const short = await get(world.users.admin.id, `/api/questions?limit=${total - 1}`);
    expect(short.body.page.nextCursor).toEqual(expect.any(String));
  });
});

describe('a row added or removed while you page', () => {
  // authorB's questions are used only here, and every request is `mine=true` as authorB, so other tests never see them.
  const mine = 'mine=true';
  const authorB = () => world.users.authorB.id;
  const create = (text: string) =>
    addQuestion(db, world, {
      text,
      authorId: authorB(),
      tags: ['technology:react', 'seniority:mid'],
    });

  it('cursor paging is not disturbed; offset paging repeats a row (shown for contrast)', async () => {
    const rows = [];
    for (let i = 0; i < 12; i++) rows.push(await create(`mine row ${i}`));
    for (const [i, r] of rows.entries())
      await setCreatedAt(r.id, `2026-04-01T00:00:${String(i).padStart(2, '0')}.000000Z`);

    const first = await get(authorB(), `/api/questions?${mine}&limit=5`);
    const seen = first.body.items.map((q: { id: string }) => q.id) as string[];
    const cursor = first.body.page.nextCursor as string;

    // Meanwhile: three NEWER questions appear, and one OLDER one (not yet read) is deleted.
    for (let i = 0; i < 3; i++)
      await setCreatedAt((await create(`new arrival ${i}`)).id, `2026-05-01T00:00:0${i}.000000Z`);
    const doomed = rows[2]!; // the 3rd oldest: further down the list than anything on page 1
    await db.question.update({ where: { id: doomed.id }, data: { deletedAt: new Date() } });

    // Cursor: continue after the last row you saw. New arrivals are above it, the deleted row is gone.
    const next = await get(
      authorB(),
      `/api/questions?${mine}&limit=50&cursor=${encodeURIComponent(cursor)}`,
    );
    const rest = next.body.items.map((q: { id: string }) => q.id) as string[];
    expect(rest.filter((id) => seen.includes(id))).toEqual([]); // nothing repeated
    expect(rest).not.toContain(doomed.id);
    expect(rest).toHaveLength(12 - 5 - 1); // the 7 unread rows minus the deleted one

    // Offset: "skip 5" now skips 5 of the NEW list, whose top 3 are the arrivals, so rows from page 1 come back.
    const byOffset = await get(authorB(), `/api/questions?${mine}&limit=5&offset=5`);
    const repeated = byOffset.body.items
      .map((q: { id: string }) => q.id)
      .filter((id: string) => seen.includes(id));
    expect(repeated.length).toBeGreaterThan(0);
  });
});

describe('a cursor cannot reveal a hidden question (SEC-04)', () => {
  /** Everything a user without an Acme grant may see, in order, straight from the database. */
  const visibleAfter = async (at: string, id: string) =>
    (
      await db.$queryRaw<{ id: string }[]>`
        SELECT id FROM question
        WHERE deleted_at IS NULL AND status = 'APPROVED' AND department_id IS NULL
          AND (created_at, id) < (${at}::timestamptz, ${id}::uuid)
        ORDER BY created_at DESC, id DESC`
    ).map((r) => r.id);

  it('a cursor built from a RESTRICTED row gives exactly the visible rows after that position, nothing more', async () => {
    const [row] = await db.$queryRaw<{ at: string }[]>`
      SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM question WHERE id = ${restrictedAcmeId}::uuid`;
    const at = row!.at;
    const res = await get(
      world.users.plain.id,
      `/api/questions?limit=50&cursor=${encodeURIComponent(cursorOf([at, restrictedAcmeId]))}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.items.map((q: { id: string }) => q.id)).toEqual(
      await visibleAfter(at, restrictedAcmeId),
    );
    expect(JSON.stringify(res.body)).not.toContain('zebrafish');
  });

  it('a cursor naming a row that never existed behaves like any other position (200, no error, no hint)', async () => {
    const res = await get(
      world.users.plain.id,
      `/api/questions?limit=50&cursor=${encodeURIComponent(cursorOf([AT0, UUID0]))}`,
    );
    expect(res.status).toBe(200);
    // It is just a position: the visible rows that sort after it, exactly like any other cursor.
    expect(res.body.items.map((q: { id: string }) => q.id)).toEqual(
      (await visibleAfter(AT0, UUID0)).slice(0, 50),
    );
  });

  it('a cursor before everything is empty with no next cursor and the true total; a cursor after everything is page 1', async () => {
    const tooOld = await get(
      world.users.plain.id,
      `/api/questions?limit=5&cursor=${encodeURIComponent(cursorOf(['2000-01-01T00:00:00.000000Z', UUID0]))}`,
    );
    expect(tooOld.body.items).toEqual([]);
    expect(tooOld.body.page.nextCursor).toBeNull();
    const pageOne = await get(world.users.plain.id, `/api/questions?limit=5`);
    expect(tooOld.body.page.total).toBe(pageOne.body.page.total); // total is about the search, not the position

    const future = await get(
      world.users.plain.id,
      `/api/questions?limit=5&cursor=${encodeURIComponent(cursorOf(['2999-01-01T00:00:00.000000Z', 'ffffffff-ffff-4fff-8fff-ffffffffffff']))}`,
    );
    expect(future.body.items).toEqual(pageOne.body.items);
  });

  it('every cursor the server hands out names the last row of a page the caller could see', async () => {
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const res: request.Response = await get(
        world.users.plain.id,
        `/api/questions?limit=4${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      const items = res.body.items as { id: string }[];
      cursor = res.body.page.nextCursor;
      if (cursor === null) break;
      expect(keyOf(cursor).at(-1)).toBe(items.at(-1)!.id);
      expect(items.map((q) => q.id)).not.toContain(restrictedAcmeId);
    }
  });

  it('the unpermitted user walks the whole list and never sees the restricted question', async () => {
    const { ids } = await walk(world.users.plain.id, '', 3);
    expect(ids).not.toContain(restrictedAcmeId);
    const granted = await walk(world.users.plainAcme.id, '', 3);
    expect(granted.ids).toContain(restrictedAcmeId); // and the grant holder does, so the zero above is not vacuous
  });
});

describe('a hostile or stale cursor is a clean 400', () => {
  const bad: [string, string, string?][] = [
    ['not base64 at all', '%%%not-base64%%%'],
    ['empty', ''],
    ['JSON that is not an array', Buffer.from('{"a":1}').toString('base64url')],
    ['a number instead of text', cursorOf([1, UUID0])],
    ['one part', cursorOf([AT0])],
    ['four parts', cursorOf(['0.5', AT0, UUID0, 'x'])],
    ['id is not a uuid', cursorOf([AT0, 'not-a-uuid'])],
    ['time without microseconds', cursorOf(['2026-03-01T00:00:00Z', UUID0])],
    ['time with a date only', cursorOf(['2026-03-01', UUID0])],
    ['SQL in the time part', cursorOf([`${AT0}'; DROP TABLE question;--`, UUID0])],
    ['rank that is not a number', cursorOf(['abc', AT0, UUID0])],
    ['negative rank', cursorOf(['-1', AT0, UUID0])],
    ['NaN rank', cursorOf(['NaN', AT0, UUID0])],
    ['over-long', 'A'.repeat(401)],
    // Well-formed text that is an IMPOSSIBLE value: the shape check passes, so only a value check can refuse it.
    ['month 13', cursorOf(['2026-13-01T00:00:00.000000Z', UUID0])],
    ['February 30', cursorOf(['2026-02-30T00:00:00.000000Z', UUID0])],
    ['hour 25', cursorOf(['2026-03-01T25:00:00.000000Z', UUID0])],
    ['minute 61', cursorOf(['2026-03-01T00:61:00.000000Z', UUID0])],
    ['second 61', cursorOf(['2026-03-01T00:00:61.000000Z', UUID0])],
    ['year 0000', cursorOf(['0000-03-01T00:00:00.000000Z', UUID0])],
    ['rank beyond float4 (1e39)', cursorOf(['1e39', AT0, UUID0]), 'q=cache'],
    ['rank with 60 digits', cursorOf(['9'.repeat(60), AT0, UUID0]), 'q=cache'],
  ];
  it.each(bad)('%s', async (_name, raw, extra) => {
    const res = await get(
      world.users.admin.id,
      `/api/questions?${extra ? `${extra}&` : ''}cursor=${encodeURIComponent(raw)}`,
    );
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toMatch(/prisma|postgres|syntax|stack/i); // no internals leak
  });

  it('cursor together with offset is a 400, even offset=0', async () => {
    for (const offset of [0, 5]) {
      const res = await get(
        world.users.admin.id,
        `/api/questions?offset=${offset}&cursor=${encodeURIComponent(cursorOf([AT0, UUID0]))}`,
      );
      expect(res.status).toBe(400);
    }
  });

  it('a cursor of the wrong kind for the search is rejected (rank cursor without a keyword, and the reverse)', async () => {
    const rankCursor = encodeURIComponent(cursorOf(['0.5', AT0, UUID0]));
    const plainCursor = encodeURIComponent(cursorOf([AT0, UUID0]));
    const a = await get(world.users.admin.id, `/api/questions?cursor=${rankCursor}`);
    const b = await get(world.users.admin.id, `/api/questions?q=cache&cursor=${plainCursor}`);
    expect([a.status, b.status]).toEqual([400, 400]);
    expect(a.body.error.code).toBe('INVALID_CURSOR');
    expect(b.body.error.code).toBe('INVALID_CURSOR');
  });
});

describe('offset still works while it is deprecated', () => {
  it('returns nextCursor, and following it equals the next offset page', async () => {
    const p1 = await get(world.users.admin.id, '/api/questions?limit=5&offset=0');
    const viaCursor = await get(
      world.users.admin.id,
      `/api/questions?limit=5&cursor=${encodeURIComponent(p1.body.page.nextCursor)}`,
    );
    const viaOffset = await get(world.users.admin.id, '/api/questions?limit=5&offset=5');
    expect(viaCursor.body.items.map((q: { id: string }) => q.id)).toEqual(
      viaOffset.body.items.map((q: { id: string }) => q.id),
    );
    expect(p1.body.page).toMatchObject({ limit: 5, offset: 0 });
  });
});
