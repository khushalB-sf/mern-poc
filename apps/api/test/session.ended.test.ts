import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildWorld,
  cookieFor,
  makeApp,
  makeDb,
  PASSWORD,
  resetDb,
  type World,
} from './helpers.js';

// A logged-in user whom an admin disables or deletes before they press Submit (T-54 follow-up).
const db = makeDb();
let world: World;
let ctx: ReturnType<typeof makeApp>;

beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
  ctx = makeApp(db);
});
afterAll(() => db.$disconnect());

const submit = (userId: string) =>
  request(ctx.app)
    .post('/api/questions')
    .set('Cookie', cookieFor(userId))
    .send({ text: 'A question typed just before the account was switched off' });

describe('POST /questions with the still-valid cookie of a user who was switched off', () => {
  it('disabled: 401 and no question is written', async () => {
    const author = world.users.authorA;
    expect((await submit(author.id)).status).toBe(201); // the same cookie works while the account is on
    const before = await db.question.count();

    const off = await request(ctx.app)
      .patch(`/api/admin/users/${author.id}`)
      .set('Cookie', cookieFor(world.users.admin.id))
      .send({ active: false });
    expect(off.status).toBe(200);

    const res = await submit(author.id);
    expect(res.status).toBe(401);
    expect(await db.question.count()).toBe(before);
  });

  it('deleted: 401 and no question is written', async () => {
    const author = world.users.authorA;
    const before = await db.question.count();
    const del = await request(ctx.app)
      .delete(`/api/admin/users/${author.id}`)
      .set('Cookie', cookieFor(world.users.admin.id));
    expect(del.status).toBeLessThan(300);

    expect((await submit(author.id)).status).toBe(401);
    expect(await db.question.count()).toBe(before);
  });

  // The gap: `active` alone was the only guard. A row marked deleted whose `active` is still true (a raw SQL
  // edit, a future code path that forgets it) must not authenticate either.
  it('deletedAt set but active left true: /auth/me is 401', async () => {
    const author = world.users.authorA;
    await db.appUser.update({ where: { id: author.id }, data: { deletedAt: new Date() } });
    const res = await request(ctx.app).get('/api/auth/me').set('Cookie', cookieFor(author.id));
    expect(res.status).toBe(401);
  });

  it('deletedAt set but active left true: a refresh is refused and the session family is revoked', async () => {
    const login = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'authora@test.dev', password: PASSWORD });
    expect(login.status).toBe(200);
    const refresh = (login.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('refresh_token='),
    )!;
    await db.appUser.update({
      where: { email: 'authora@test.dev' },
      data: { deletedAt: new Date() },
    });

    const res = await request(ctx.app)
      .post('/api/auth/refresh')
      .set('Cookie', refresh.split(';')[0]!);
    expect(res.status).toBe(401);
    const rows = await db.refreshToken.findMany({
      where: { NOT: { tokenHash: { startsWith: 'test-session-' } } },
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
  });
});
