/** T-45 (1): two instances must not run the same job at the same moment. The lock is a Postgres advisory lock held by a transaction. */
import { afterAll, describe, expect, it } from 'vitest';
import { runExclusive } from '../src/maintenance.js';
import { makeDb } from './helpers.js';

const db = makeDb();
afterAll(() => db.$disconnect());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const name = () => `test-job-${Math.random().toString(36).slice(2)}`;

describe('runExclusive', () => {
  it('two instances starting the same job together: it runs once, the other is told to skip', async () => {
    const job = name();
    let runs = 0;
    const work = async () => {
      runs++;
      await sleep(300); // long enough that the second caller arrives while the first holds the lock
    };
    // Two separate clients = two "replicas" that share nothing but the database.
    const other = makeDb();
    try {
      const results = await Promise.all([
        runExclusive(db, job, work),
        runExclusive(other, job, work),
      ]);
      expect(runs).toBe(1);
      expect(results.filter((r) => r === 'ran')).toHaveLength(1);
      expect(results.filter((r) => r === 'skipped')).toHaveLength(1);
    } finally {
      await other.$disconnect();
    }
  });

  it('different jobs do not block each other', async () => {
    let runs = 0;
    const work = async () => {
      runs++;
      await sleep(200);
    };
    const results = await Promise.all([
      runExclusive(db, name(), work),
      runExclusive(db, name(), work),
    ]);
    expect(results).toEqual(['ran', 'ran']);
    expect(runs).toBe(2);
  });

  it('the lock is gone afterwards, also when the job throws', async () => {
    const job = name();
    await expect(
      runExclusive(db, job, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    // Not "skipped": a job that failed must not hold the lock for ever.
    expect(await runExclusive(db, job, async () => {})).toBe('ran');
    expect(await runExclusive(db, job, async () => {})).toBe('ran');
  });

  it('a job that takes longer than the transaction default (5 s) is not cut short', async () => {
    const job = name();
    const result = await runExclusive(db, job, () => sleep(5500));
    expect(result).toBe('ran');
  }, 15_000);
});
