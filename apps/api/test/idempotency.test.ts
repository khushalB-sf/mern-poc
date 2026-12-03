/** Idempotency keys (T-42): a retry of a write must be safe. See docs/201/T-42-idempotency-keys.md. */
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildWorld, cookieFor, makeApp, makeDb, resetDb, type World } from './helpers.js';

const db = makeDb();
const { app } = makeApp(db);
let world: World;
beforeEach(async () => {
  await resetDb(db);
  world = await buildWorld(db);
});
afterAll(() => db.$disconnect());

const TEXT = 'How would you shard a write-heavy table without downtime?';
const post = (u: { id: string }, body: object, key?: string) => {
  const r = request(app).post('/api/questions').set('Cookie', cookieFor(u.id));
  return (key ? r.set('Idempotency-Key', key) : r).send(body);
};

describe('without a key (the control: behaviour must stay exactly as before)', () => {
  // The retry of a create whose reply was lost: the first attempt DID succeed.
  it('a retry of a successful create is refused as a duplicate of itself, and writes nothing', async () => {
    const first = await post(world.users.authorA, { text: TEXT });
    expect(first.status).toBe(201);
    const retry = await post(world.users.authorA, { text: TEXT });
    expect(retry.status).toBe(409);
    expect(retry.body.error.code).toBe('DUPLICATE_SUSPECTED');
    expect(retry.body.error.matches[0].id).toBe(first.body.question.id);
    expect(await db.question.count({ where: { text: TEXT } })).toBe(1);
  });
});
