/**
 * T-45 (3): what the loop does about time. A restart does not lose a run, a long outage is one catch-up run and not twelve, a run
 * that is still going is not started again, and a stopped worker waits for the run in progress.
 */
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMaintenance, type Job } from '../src/maintenance.js';
import { makeDb, resetDb } from './helpers.js';

const db = makeDb();
const quiet = pino({ level: 'silent' });
const HOUR = 3600 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const running: { stop(): Promise<void> }[] = [];

const job = (over: Partial<Job> = {}): Job => ({
  name: 'sched-job',
  what: 'did the thing',
  everyMs: 6 * HOUR,
  run: async () => 1,
  ...over,
});
const lastSuccess = (name: string, msAgo: number) =>
  db.jobRun.create({ data: { name, lastSuccessAt: new Date(Date.now() - msAgo) } });
const start = (jobs: Job[], tickMs = 40) => {
  const m = startMaintenance(db, quiet, { jobs, tickMs });
  running.push(m);
  return m;
};

beforeEach(() => resetDb(db));
afterEach(async () => {
  await Promise.all(running.splice(0).map((m) => m.stop()));
});

describe('missed runs', () => {
  it('a worker that was down for 20 hours runs the overdue job at once when it starts, not six hours after', async () => {
    await lastSuccess('sched-job', 20 * HOUR);
    const run = vi.fn(async () => 1);
    start([job({ run })]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });

  it('the overdue run happens at start, not at the first tick (here the first tick is ten minutes away)', async () => {
    await lastSuccess('sched-job', 20 * HOUR);
    const run = vi.fn(async () => 1);
    start([job({ run })], 600_000);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });

  it('a long outage is ONE catch-up run, not one per missed tick (these jobs delete "everything older than X": the rest would find nothing)', async () => {
    await lastSuccess('sched-job', 72 * HOUR); // twelve six-hour ticks missed
    const run = vi.fn(async () => 1);
    start([job({ run })]);
    await sleep(400); // ~10 ticks
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a restart shortly after a success does not run it again, but keeps the schedule: it runs when the interval is up', async () => {
    await lastSuccess('sched-job', 300);
    const run = vi.fn(async () => 1);
    start([job({ run, everyMs: 700 })]); // due about 400 ms from now
    await sleep(150);
    expect(run).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });
});

describe('overlap', () => {
  it('a run that is still going when the next tick comes is not started again', async () => {
    const run = vi.fn(async () => {
      await sleep(300); // several ticks long
      return 1;
    });
    // everyMs is short, so the job is "due" again at every tick: only the in-process guard (and the lock) can stop a second start.
    start([job({ run, everyMs: 10 })]);
    await sleep(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('two workers on the same database run an overdue job once between them', async () => {
    await lastSuccess('sched-job', 20 * HOUR);
    const run = vi.fn(async () => {
      await sleep(100);
      return 1;
    });
    const other = makeDb();
    try {
      start([job({ run })]);
      const second = startMaintenance(other, quiet, { jobs: [job({ run })], tickMs: 40 });
      running.push(second);
      await sleep(500);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await Promise.all(running.splice(0).map((m) => m.stop()));
      await other.$disconnect();
    }
  });
});

describe('stopping', () => {
  it('stop() waits for the run in progress, and nothing starts after it', async () => {
    let finished = false;
    const run = vi.fn(async () => {
      await sleep(250);
      finished = true;
      return 1;
    });
    const m = start([job({ run, everyMs: 10 })]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await m.stop();
    expect(finished).toBe(true);
    await sleep(150);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
