/**
 * T-45 (2): every run of a job leaves a row, the row decides whether the job is due (so replicas run it once per tick, not once each),
 * and the API turns it into a number a person can alert on.
 */
import pino from 'pino';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RETRY_AFTER_FAILURE_MS, runJob, type Job } from '../src/maintenance.js';
import { createMetrics } from '../src/http/metrics.js';
import type { Db } from '../src/db/prisma.js';
import { captureLogger, makeApp, makeDb, resetDb } from './helpers.js';

const db = makeDb();
const quiet = pino({ level: 'silent' });
const HOUR = 3600 * 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NOW = Date.parse('2026-12-04T10:00:00Z');

const job = (over: Partial<Job> = {}): Job => ({
  name: 'test-job',
  what: 'did the thing',
  everyMs: 6 * HOUR,
  run: async () => 3,
  ...over,
});
const row = () => db.jobRun.findUniqueOrThrow({ where: { name: 'test-job' } });

beforeEach(() => resetDb(db));
afterAll(() => db.$disconnect());

describe('runJob records what happened', () => {
  it('a first run is due, runs, and leaves when, how long and how many rows', async () => {
    expect(await runJob(db, quiet, job(), NOW)).toBe('ran');
    const r = await row();
    expect(r.lastSuccessAt?.getTime()).toBe(NOW);
    expect(r.lastChanged).toBe(3);
    expect(r.lastError).toBeNull();
    expect(r.lastDurationMs).toBeGreaterThanOrEqual(0);
  });

  it('logs how many rows changed, but nothing when none did', async () => {
    const a = captureLogger();
    await runJob(db, a.logger, job({ run: async () => 2 }), NOW);
    expect(a.lines.join('')).toContain('did the thing');
    const b = captureLogger();
    await runJob(db, b.logger, job({ run: async () => 0 }), NOW + 7 * HOUR);
    expect(b.lines).toHaveLength(0);
  });
});

describe('the row decides whether a job is due: once per tick, whoever asks', () => {
  it('a job that succeeded less than one interval ago is not run again', async () => {
    const run = vi.fn(async () => 1);
    await runJob(db, quiet, job({ run }), NOW);
    expect(await runJob(db, quiet, job({ run }), NOW + 6 * HOUR - 1)).toBe('not-due');
    expect(run).toHaveBeenCalledTimes(1);
    expect(await runJob(db, quiet, job({ run }), NOW + 6 * HOUR)).toBe('ran');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('a second instance that arrives just after the first finished does nothing (the lock alone would run it twice)', async () => {
    const run = vi.fn(async () => 1);
    const other = makeDb();
    try {
      expect(await runJob(db, quiet, job({ run }), NOW)).toBe('ran');
      expect(await runJob(other, quiet, job({ run }), NOW + 1000)).toBe('not-due');
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await other.$disconnect();
    }
  });

  it('two instances asking at once: the job runs once, whichever way the other one is turned away', async () => {
    const run = vi.fn(async () => {
      await sleep(300);
      return 1;
    });
    const other = makeDb();
    try {
      const results = await Promise.all([
        runJob(db, quiet, job({ run }), NOW),
        runJob(other, quiet, job({ run }), NOW),
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(results.filter((r) => r === 'ran')).toHaveLength(1);
      expect(results.filter((r) => r !== 'ran')).toHaveLength(1);
    } finally {
      await other.$disconnect();
    }
  });
});

describe('the second look, inside the lock', () => {
  it('an instance whose first look was stale (the other finished in between) still does not run it again', async () => {
    const run = vi.fn(async () => 1);
    await runJob(db, quiet, job({ run }), NOW); // the other instance has finished
    // This instance read the table a moment BEFORE that finished: its first look says "never run".
    let looks = 0;
    const stale = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'jobRun') return Reflect.get(target, prop, receiver);
        return new Proxy(target.jobRun, {
          get(jr, m) {
            if (m === 'findUnique')
              return (a: never) => (looks++ === 0 ? Promise.resolve(null) : jr.findUnique(a));
            return Reflect.get(jr, m);
          },
        });
      },
    });
    expect(await runJob(stale, quiet, job({ run }), NOW + 1000)).toBe('not-due');
    expect(looks).toBeGreaterThanOrEqual(2); // it did look again, under the lock
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('a failing job is visible and is not hammered', () => {
  const failing = job({
    run: async () => {
      throw new Error('disk on fire');
    },
  });

  it('records the failure, does NOT move last_success_at, and does not throw into the timer', async () => {
    await runJob(db, quiet, job(), NOW); // a success first
    const { logger, lines } = captureLogger();
    expect(await runJob(db, logger, failing, NOW + 7 * HOUR)).toBe('failed');
    const r = await row();
    expect(r.lastSuccessAt?.getTime()).toBe(NOW); // still the old success: the metric goes stale, the alert fires
    expect(r.lastFailureAt?.getTime()).toBe(NOW + 7 * HOUR);
    expect(r.lastError).toContain('disk on fire');
    expect(lines.join('')).toContain('housekeeping failed');
  });

  it('is not retried until the retry delay has passed (min of the interval and five minutes), then is', async () => {
    const run = vi.fn(async () => {
      throw new Error('nope');
    });
    await runJob(db, quiet, job({ run }), NOW); // never succeeded: due at once, fails
    expect(await runJob(db, quiet, job({ run }), NOW + RETRY_AFTER_FAILURE_MS - 1)).toBe('not-due');
    expect(await runJob(db, quiet, job({ run }), NOW + RETRY_AFTER_FAILURE_MS)).toBe('failed');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('a later success clears the error', async () => {
    await runJob(db, quiet, failing, NOW);
    await runJob(db, quiet, job(), NOW + RETRY_AFTER_FAILURE_MS);
    const r = await row();
    expect(r.lastError).toBeNull();
    expect(r.lastSuccessAt?.getTime()).toBe(NOW + RETRY_AFTER_FAILURE_MS);
  });

  it('keeps the stored error short and never lets a long one break the write', async () => {
    const long = job({
      run: async () => {
        throw new Error('x'.repeat(5000));
      },
    });
    await runJob(db, quiet, long, NOW);
    expect((await row()).lastError!.length).toBeLessThanOrEqual(500);
  });
});

describe('the API exposes the row as numbers, because the thing that notices a dead worker cannot be the worker', () => {
  const TOKEN = 'm'.repeat(20);
  const { app } = makeApp(db, { METRICS_TOKEN: TOKEN });
  const scrape = async () =>
    (await request(app).get('/api/metrics').set('Authorization', `Bearer ${TOKEN}`)).text;
  const value = (text: string, metric: string, jobName: string) => {
    const m = new RegExp(`^${metric}\\{job="${jobName}"\\} (\\S+)$`, 'm').exec(text);
    return m ? Number(m[1]) : undefined;
  };

  it('a job that has never run still has a series, at 0, so "never started" looks stale instead of absent', async () => {
    const text = await scrape();
    expect(value(text, 'job_last_success_timestamp_seconds', 'purge-tokens')).toBe(0);
    expect(value(text, 'job_interval_seconds', 'purge-tokens')).toBe(6 * 3600);
  });

  it('after a run the gauge is the time of the success, in seconds', async () => {
    const { JOBS } = await import('../src/maintenance.js');
    const tokens = JOBS.find((j) => j.name === 'purge-tokens')!;
    await runJob(db, quiet, tokens, NOW);
    expect(value(await scrape(), 'job_last_success_timestamp_seconds', 'purge-tokens')).toBe(
      NOW / 1000,
    );
  });

  it('a database that does not answer does not break the scrape: the other numbers are still served', async () => {
    const broken = {
      jobRun: { findMany: () => Promise.reject(new Error('db down')) },
    } as unknown as Db;
    const m = createMetrics(TOKEN, broken);
    const res = await request(express().get('/m', m.handler))
      .get('/m')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('job_interval_seconds{job="purge-tokens"}');
  });
});
