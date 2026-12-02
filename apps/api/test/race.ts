/**
 * A deterministic way to run two requests "at the same moment" against a real Postgres.
 *
 * Firing two requests with Promise.all usually works, but then WHICH one wins is luck, and a test that passes by luck
 * proves little. Instead:
 *   1. a separate connection takes the lock the requests will need, and holds it;
 *   2. request A starts and is seen waiting on that lock (pg_stat_activity says so, no sleeping);
 *   3. request B starts and is seen waiting too, so both are now INSIDE their transactions at once;
 *   4. the lock is released, and Postgres lets them through one at a time, A first.
 * Running the pair again with A and B swapped covers the other order. The result is the real race window, in a known order.
 */
import pg from 'pg';
import { testDatabaseUrl } from './testDb.js';

async function connect() {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  return c;
}

/** How many other connections to the test database are waiting for a lock right now. */
async function blockedCount(observer: pg.Client) {
  const { rows } = await observer.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
  );
  return rows[0]!.n;
}

async function waitUntilBlocked(observer: pg.Client, n: number, what: string) {
  const deadline = Date.now() + 3000; // shorter than the test timeout, so a missing lock reports itself instead of timing out
  while ((await blockedCount(observer)) < n) {
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${n} request(s) to block on the lock (${what})`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Runs `first` and `second` so that both are inside their transactions at the same time, and `first` gets the lock first.
 * `lockSql` is the statement that takes the lock both of them need (for example `SELECT 1 FROM question WHERE id = '…' FOR UPDATE`).
 */
export async function race<A, B>(
  lockSql: string,
  first: () => PromiseLike<A>,
  second: () => PromiseLike<B>,
): Promise<{ first: A; second: B }> {
  const holder = await connect();
  const observer = await connect();
  try {
    await holder.query('BEGIN');
    await holder.query(lockSql);
    const a = Promise.resolve(first());
    await waitUntilBlocked(observer, 1, 'first');
    const b = Promise.resolve(second());
    await waitUntilBlocked(observer, 2, 'second');
    await holder.query('COMMIT'); // let them through; A queued first, so A goes first
    const [ra, rb] = await Promise.all([a, b]);
    return { first: ra, second: rb };
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end();
    await observer.end();
  }
}

/**
 * Like `race`, for any number of requests: all of them are inside their transactions waiting on `lockSql` (a holder takes
 * it first), then the lock is released and they all go at once. The order they run in is whatever Postgres decides.
 */
export async function stampede<T>(
  lockSql: string,
  requests: (() => PromiseLike<T>)[],
): Promise<T[]> {
  const holder = await connect();
  const observer = await connect();
  try {
    await holder.query('BEGIN');
    await holder.query(lockSql);
    const running = requests.map((r) => Promise.resolve(r()));
    await waitUntilBlocked(observer, requests.length, `all ${requests.length}`);
    await holder.query('COMMIT');
    return await Promise.all(running);
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end();
    await observer.end();
  }
}
