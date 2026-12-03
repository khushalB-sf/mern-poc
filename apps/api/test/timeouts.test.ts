/**
 * T-41, subtask 1: every wait has a bound, and what the caller sees when a bound is hit is a 503, not a 500.
 * Each bound has a CONTROL (the same situation without the bound, which must still be waiting) so that a green test
 * means "the bound did it", not "the situation never arose" (see docs/201/T-41-resilience.md).
 */
import net, { type AddressInfo } from 'node:net';
import request from 'supertest';
import { ZodError } from 'zod';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/prisma.js';
import { isTransientDbError } from '../src/db/transient.js';
import { listen } from '../src/http/listen.js';
import { SERVER_LIMITS } from '../src/limits.js';
import { cookieFor, makeApp } from './helpers.js';
import { testDatabaseUrl } from './testDb.js';

const sockets = new Set<net.Socket>();
const servers: net.Server[] = [];
async function blackHole() {
  const srv = net.createServer((s) => sockets.add(s)); // accepts, never answers
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return (srv.address() as AddressInfo).port;
}
async function closedPort() {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  await new Promise((r) => srv.close(r));
  return port;
}
const urlFor = (port: number) => `postgresql://qb:x@127.0.0.1:${port}/qb`;
const pending = Symbol('still waiting');
/** Resolves to `pending` if the promise has not settled within `ms`. */
const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p.catch((e: unknown) => e), new Promise((r) => setTimeout(() => r(pending), ms))]);

afterAll(() => {
  for (const s of sockets) s.destroy();
  for (const s of servers) s.close();
});

describe('a silent database', () => {
  it('without a connect bound a request waits for ever (the control)', async () => {
    const db = createDb(urlFor(await blackHole()));
    try {
      expect(await within(db.$queryRaw`SELECT 1 AS x`, 800)).toBe(pending);
    } finally {
      void db.$disconnect().catch(() => {});
    }
  });

  it('with DB_CONNECT_TIMEOUT_MS the request fails fast', async () => {
    const db = createDb(urlFor(await blackHole()), { connectTimeoutMs: 300 });
    try {
      const t0 = performance.now();
      const err = await within(db.$queryRaw`SELECT 1 AS x`, 3000);
      expect(err).not.toBe(pending);
      expect(performance.now() - t0).toBeLessThan(1500);
      expect(isTransientDbError(err)).toBe(true);
    } finally {
      void db.$disconnect().catch(() => {});
    }
  });
});

describe('a full connection pool', () => {
  it('a waiter gives up after the bound, and the pool is usable again once the holder finishes', async () => {
    const db = createDb(testDatabaseUrl(), { poolMax: 1, connectTimeoutMs: 300 });
    try {
      // Prisma queries are lazy: the async wrapper is what STARTS the long query (otherwise nothing holds the connection).
      const holder = (async () => db.$queryRaw`SELECT 1 AS x FROM pg_sleep(1.2)`)();
      await new Promise((r) => setTimeout(r, 200));
      const t0 = performance.now();
      const err = await within((async () => db.$queryRaw`SELECT 2 AS x`)(), 3000);
      const waited = performance.now() - t0;
      expect(err).not.toBe(pending);
      expect(waited).toBeLessThan(900); // gave up at the bound, not when the holder finished (about 1 s later)
      expect(isTransientDbError(err)).toBe(true);
      await holder;
      expect(await db.$queryRaw`SELECT 3 AS x`).toEqual([{ x: 3 }]);
    } finally {
      await db.$disconnect();
    }
  });

  it('without the bound the waiter simply queues (the control)', async () => {
    const db = createDb(testDatabaseUrl(), { poolMax: 1 });
    try {
      const holder = (async () => db.$queryRaw`SELECT 1 AS x FROM pg_sleep(1)`)();
      await new Promise((r) => setTimeout(r, 200));
      const t0 = performance.now();
      expect(await (async () => db.$queryRaw`SELECT 2 AS x`)()).toEqual([{ x: 2 }]);
      expect(performance.now() - t0).toBeGreaterThan(500); // it waited for the holder
      await holder;
    } finally {
      await db.$disconnect();
    }
  });
});

describe('what the caller sees: 503, uniform body, Retry-After', () => {
  it('a database that never answers becomes a 503 UNAVAILABLE, quickly, not a 500 and not a hang', async () => {
    const db = createDb(urlFor(await blackHole()), { connectTimeoutMs: 300 });
    try {
      const { app, lines } = makeApp(db);
      const t0 = performance.now();
      const res = await request(app)
        .get('/api/auth/me')
        .set('Cookie', cookieFor('00000000-0000-4000-8000-000000000001'));
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('2');
      // The body is the API's one error shape and says nothing about the cause.
      expect(res.body).toEqual({
        error: {
          code: 'UNAVAILABLE',
          message: 'The service is temporarily unavailable, try again in a moment',
        },
      });
      expect(performance.now() - t0).toBeLessThan(2000);
      expect(lines.join('\n')).toMatch(/database unavailable/); // the cause is in the log
    } finally {
      void db.$disconnect().catch(() => {});
    }
  });

  it('a database that is down (refused) is the same 503', async () => {
    const db = createDb(urlFor(await closedPort()), { connectTimeoutMs: 300 });
    try {
      const { app } = makeApp(db);
      const res = await request(app)
        .get('/api/auth/me')
        .set('Cookie', cookieFor('00000000-0000-4000-8000-000000000001'));
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('UNAVAILABLE');
    } finally {
      void db.$disconnect().catch(() => {});
    }
  });

  it('a statement cancelled by statement_timeout is transient; a bug and a bad request are not', async () => {
    const db = createDb(testDatabaseUrl(), { statementTimeoutMs: 200 });
    try {
      const err = await (async () => db.$queryRaw`SELECT 1 AS x FROM pg_sleep(2)`)().catch(
        (e: unknown) => e,
      );
      expect(isTransientDbError(err)).toBe(true);
    } finally {
      await db.$disconnect();
    }
    expect(isTransientDbError(Object.assign(new Error('unique'), { code: 'P2002' }))).toBe(false);
    expect(isTransientDbError(new Error('boom'))).toBe(false);
    expect(isTransientDbError(new ZodError([]))).toBe(false);
    expect(isTransientDbError(null)).toBe(false);
    expect(isTransientDbError('Connection terminated')).toBe(false); // only error objects count
  });
});

describe('which database errors are "busy, try again" (a table, so a code cannot be dropped unnoticed)', () => {
  const prisma = (code: string) => Object.assign(new Error('x'), { code });
  const sqlstate = (originalCode: string) =>
    Object.assign(new Error('x'), {
      code: 'P2010',
      meta: { driverAdapterError: { cause: { originalCode } } },
    });
  it.each(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028'])('Prisma %s is transient', (c) => {
    expect(isTransientDbError(prisma(c))).toBe(true);
  });
  it.each([
    ['57014', 'statement_timeout cancelled it'],
    ['57P01', 'the server is shutting down'],
    ['57P03', 'the server is starting up'],
    ['53300', 'too many connections'],
  ])('SQLSTATE %s (%s) is transient', (c) => {
    expect(isTransientDbError(sqlstate(c))).toBe(true);
  });
  it.each([
    ['P2002', 'unique violation'],
    ['P2025', 'record not found'],
    ['P2003', 'foreign key'],
  ])('Prisma %s (%s) is NOT: a retry would fail the same way', (c) => {
    expect(isTransientDbError(prisma(c))).toBe(false);
  });
  it.each(['23505', '23503', '42P01'])('SQLSTATE %s is NOT transient', (c) => {
    expect(isTransientDbError(sqlstate(c))).toBe(false);
  });
});

describe('Node waits on a slow client only as long as src/limits.ts says', () => {
  /** Opens a connection, sends half a request line and stalls. Resolves with how long until the server closes it (or `null`). */
  async function stall(port: number, giveUpMs: number) {
    return new Promise<{ ms: number | null; reply: string }>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      let reply = '';
      const t0 = performance.now();
      s.on('data', (d) => (reply += String(d)));
      s.on('connect', () => s.write('GET /api/health/live HTTP/1.1\r\nHost: x\r\n')); // no blank line: headers never complete
      s.on('close', () => resolve({ ms: performance.now() - t0, reply }));
      setTimeout(() => {
        s.destroy();
        resolve({ ms: null, reply });
      }, giveUpMs);
    });
  }
  const FAST = {
    ...SERVER_LIMITS,
    headersTimeoutMs: 300,
    requestTimeoutMs: 600,
    checkIntervalMs: 100,
  };

  it('closes a connection that never finishes its headers (408)', async () => {
    const { app } = makeApp(createDb(testDatabaseUrl()));
    const server = listen(app, 0, undefined, FAST);
    await new Promise((r) => server.once('listening', r));
    try {
      const r = await stall((server.address() as AddressInfo).port, 3000);
      expect(r.ms).not.toBeNull();
      expect(r.ms!).toBeLessThan(1500);
      expect(r.reply).toMatch(/^HTTP\/1\.1 408/);
    } finally {
      server.close();
    }
  });

  it("the control: with Node's own check interval the same stall is still open after 2 s", async () => {
    const { app } = makeApp(createDb(testDatabaseUrl()));
    // The same limits but the check interval Node uses when nobody sets it: this is what app.listen() gave us.
    const server = listen(app, 0, undefined, { ...FAST, checkIntervalMs: 30_000 });
    await new Promise((r) => server.once('listening', r));
    try {
      const r = await stall((server.address() as AddressInfo).port, 2000);
      expect(r.ms).toBeNull(); // nothing closed it
    } finally {
      server.close();
    }
  });

  it('the real server gets the real limits', async () => {
    const { app } = makeApp(createDb(testDatabaseUrl()));
    const server = listen(app, 0);
    await new Promise((r) => server.once('listening', r));
    try {
      expect(server.headersTimeout).toBe(SERVER_LIMITS.headersTimeoutMs);
      expect(server.requestTimeout).toBe(SERVER_LIMITS.requestTimeoutMs);
      expect(server.keepAliveTimeout).toBe(SERVER_LIMITS.keepAliveTimeoutMs);
      expect(server.headersTimeout).toBeLessThan(server.requestTimeout);
    } finally {
      server.close();
    }
  });
});
