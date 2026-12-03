/**
 * T-41 spike: what does each network edge do TODAY when the other side is slow, silent or gone? Measured, not remembered.
 * Output is pasted into docs/201/T-41-resilience.md ("What the spike measured"). Nothing here touches your data: the only
 * database work is `pg_sleep` and `SELECT 1` against DATABASE_URL, and the fake servers listen on 127.0.0.1.
 *
 *   npm run resilience-spike -w @qb/api
 *
 * A "black hole" is a TCP server that accepts the connection and never answers (what a hung or firewalled peer looks like once
 * the SYN got through). "Refused" is a closed port. "Reset" accepts and immediately destroys the socket.
 */
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { config } from 'dotenv';
import express from 'express';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { perIpLimit, useRateLimitStore } from '../src/http/rateLimit.js';
import { redisStoreFactory } from '../src/http/redisStore.js';

config({ path: resolve(import.meta.dirname, '../../../.env'), quiet: true });

const now = () => performance.now();
const round = (n: number) => Math.round(n);
const CAP = 7000;

async function listen(onConn: (s: net.Socket) => void) {
  const srv = net.createServer(onConn);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: (srv.address() as AddressInfo).port };
}
async function closedPort() {
  const { srv, port } = await listen(() => {});
  await new Promise((r) => srv.close(r));
  return port;
}
const holes = new Set<net.Socket>();
const blackHole = () => listen((s) => holes.add(s));
const resetter = () => listen((s) => s.destroy());

/** Time a promise, but stop waiting after CAP and say so. */
async function timed<T>(fn: () => Promise<T>): Promise<string> {
  const t0 = now();
  const res = await Promise.race([
    fn().then(
      () => 'ok',
      (e: unknown) =>
        `error ${(e as { code?: string }).code ?? (e as Error).name}: ${String((e as Error).message)
          .replace(/\\s+/g, ' ')
          .slice(0, 90)}`,
    ),
    new Promise<string>((r) => setTimeout(() => r('STILL WAITING'), CAP)),
  ]);
  const ms = round(now() - t0);
  return res === 'STILL WAITING' ? `still waiting after ${CAP} ms (no bound)` : `${ms} ms, ${res}`;
}

async function section1() {
  console.log('\n## 1. Node http.Server defaults (Node ' + process.version + ')');
  const s = http.createServer();
  for (const k of [
    'requestTimeout',
    'headersTimeout',
    'keepAliveTimeout',
    'timeout',
    'maxRequestsPerSocket',
  ] as const)
    console.log(`${k}: ${s[k]}`);
  s.close();
}

async function section2() {
  console.log('\n## 2. Postgres edge: pool connect');
  const bh = await blackHole();
  const refused = await closedPort();
  const rs = await resetter();
  const mk = (port: number, extra: Record<string, unknown> = {}) =>
    new PrismaClient({
      adapter: new PrismaPg({
        connectionString: `postgresql://qb:x@127.0.0.1:${port}/qb`,
        ...extra,
      }),
    });
  for (const [label, port] of [
    ['black hole', bh.port],
    ['refused', refused],
    ['reset', rs.port],
  ] as const) {
    const db = mk(port);
    console.log(`${label}, no connect bound: ${await timed(() => db.$queryRaw`SELECT 1`)}`);
    void db.$disconnect().catch(() => {});
  }
  const db2 = mk(bh.port, { connectionTimeoutMillis: 1500 });
  console.log(
    `black hole, connectionTimeoutMillis 1500: ${await timed(() => db2.$queryRaw`SELECT 1`)}`,
  );
  void db2.$disconnect().catch(() => {});
  for (const s of holes) s.destroy();
  bh.srv.close();
  rs.srv.close();

  console.log(
    '\n## 2b. Postgres edge: the pool is full (pool max 3, three connections busy for 3 s, then a 4th query)',
  );
  const url = process.env.DATABASE_URL;
  if (!url) return console.log('DATABASE_URL not set: skipped');
  for (const bound of [undefined, 1000]) {
    const db = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: url,
        max: 3,
        ...(bound ? { connectionTimeoutMillis: bound } : {}),
      }),
    });
    // Prisma queries are LAZY: they run only when awaited or .then()-ed, so wrap them to start now.
    const busy = Array.from(
      { length: 3 },
      async () => db.$queryRaw`SELECT 1 AS x FROM pg_sleep(3)`,
    );
    await new Promise((r) => setTimeout(r, 500));
    console.log(
      `4th query, connectionTimeoutMillis ${bound ?? 'unset'}: ${await timed(async () => db.$queryRaw`SELECT 1 AS x`)}`,
    );
    await Promise.allSettled(busy);
    await db.$disconnect();
  }

  console.log(
    '\n## 2c. Postgres edge: a statement that runs 6 s inside a transaction (Prisma interactive timeout default 5000 ms)',
  );
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: url, statement_timeout: 15000 }),
  });
  console.log(
    `6 s statement inside $transaction: ${await timed(() =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 AS x FROM pg_sleep(6)`;
      }),
    )}`,
  );
  await db.$disconnect();
}

async function section3() {
  console.log(
    '\n## 3. Redis edge: what a request pays while the rate-limit store is unhealthy (production factory: commandTimeout 250 ms and the circuit breaker; before T-41 it was 1000 ms and no breaker)',
  );
  const bh = await blackHole();
  const refused = await closedPort();
  const rs = await resetter();
  for (const stack of [1, 2]) {
    for (const [label, port] of [
      ['refused', refused],
      ['black hole', bh.port],
      ['reset', rs.port],
    ] as const) {
      const { client, factory } = redisStoreFactory(`redis://127.0.0.1:${port}`);
      useRateLimitStore(factory);
      const app = express();
      for (let i = 0; i < stack; i++) app.use(perIpLimit(1000));
      app.get('/', (_req, res) => void res.json({ ok: true }));
      const srv = app.listen(0, '127.0.0.1');
      await new Promise((r) => srv.once('listening', r));
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
      const times: number[] = [];
      for (let i = 0; i < 6; i++) {
        const t0 = now();
        const r = await fetch(url);
        await r.text();
        times.push(round(now() - t0));
        if (r.status !== 200) times.push(-r.status);
      }
      console.log(`${stack} limiter(s), ${label}: request times (ms, in order) ${times.join(' ')}`);
      useRateLimitStore(undefined);
      client.disconnect();
      srv.close();
    }
  }
  for (const s of holes) s.destroy();
  bh.srv.close();
  rs.srv.close();
}

// SECTIONS=1,3 runs only those (section 2 needs the database).
const only = new Set((process.env.SECTIONS ?? '1,2,3').split(','));
if (only.has('1')) await section1();
if (only.has('2')) await section2();
if (only.has('3')) await section3();
process.exit(0);
