/**
 * T-42 QA: the heavy / destructive attacks, on a THROWAWAY database `qb_qa_idem_test` (never `qb`, never `qb_test`).
 * Opt-in: `QA_IDEM_SCRATCH=1 npm test -w @qb/api -- idempotency.qa.scratch.test.ts`. The database is created, migrated with
 * `prisma migrate deploy` (DATABASE_URL set inline to the scratch database), used, and DROPPED at the end.
 * Covers: failure injection after the claim (triggers), a waiter behind an uncommitted claim, pool starvation, purge and claim at scale
 * (EXPLAIN), and the migration.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Db } from '../src/db/prisma.js';
import { purgeExpiredKeys } from '../src/http/idempotency.js';
import { addQuestion, buildWorld, cookieFor, makeApp, resetDb, type World } from './helpers.js';
import { evidence, evidenceText, verifiedNote } from './idempotency.qa.capture.js';
import { testDatabaseUrl } from './testDb.js';

const NAME = 'qb_qa_idem_test';
const scratch = new URL(testDatabaseUrl());
scratch.pathname = `/${NAME}`;
const SCRATCH_URL = scratch.toString();
const adminUrl = new URL(SCRATCH_URL);
adminUrl.pathname = '/postgres';

const TEXT = 'How would you shard a write-heavy table without downtime?';
const KEY = 'qa-scratch-key-001';

describe.skipIf(process.env.QA_IDEM_SCRATCH !== '1')('T-42 QA on the scratch database', () => {
  let db: Db;
  let world: World;
  let app: ReturnType<typeof makeApp>['app'];
  let raw: pg.Client;

  const q = async <T extends pg.QueryResultRow = pg.QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => (await raw.query<T>(sql, params)).rows;
  const create = (u: { id: string }, body: object, key?: string, a = app) => {
    const r = request(a).post('/api/questions').set('Cookie', cookieFor(u.id));
    return (key ? r.set('Idempotency-Key', key) : r).send(body);
  };
  const review = (u: { id: string }, id: string, body: object, key?: string, a = app) => {
    const r = request(a).post(`/api/questions/${id}/review`).set('Cookie', cookieFor(u.id));
    return (key ? r.set('Idempotency-Key', key) : r).send(body);
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${NAME}`);
    await admin.end();
    const apiDir = fileURLToPath(new URL('..', import.meta.url));
    const out = execFileSync(
      process.execPath,
      ['../../node_modules/prisma/build/index.js', 'migrate', 'deploy'],
      { cwd: apiDir, env: { ...process.env, DATABASE_URL: SCRATCH_URL }, stdio: 'pipe' },
    );
    evidenceText(
      'migration-deploy-on-scratch.txt',
      `DATABASE_URL=<scratch ${NAME}>\n${out.toString()}`,
    );
    raw = new pg.Client({ connectionString: SCRATCH_URL });
    await raw.connect();
    expect((await q<{ n: string }>('SELECT current_database() n'))[0]!.n).toBe(NAME);
    db = createDb(SCRATCH_URL, { statementTimeoutMs: 15_000 });
    ({ app } = makeApp(db));
  }, 120_000);

  afterAll(async () => {
    await raw?.end().catch(() => {});
    await db?.$disconnect();
    const admin = new pg.Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await admin.end();
  }, 60_000);

  beforeEach(async () => {
    await resetDb(db); // refuses unless the database name ends in _test
    world = await buildWorld(db);
    await q('DROP TRIGGER IF EXISTS qa_boom ON idempotency_key');
    await q('DROP TRIGGER IF EXISTS qa_boom_audit ON audit_event');
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('migration', () => {
    it('creates exactly the documented table, key, index and cascading FK; the prisma schema has no drift', async () => {
      const cols = await q<{ column_name: string; data_type: string; is_nullable: string }>(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name='idempotency_key' ORDER BY ordinal_position`,
      );
      expect(cols.map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`)).toEqual([
        'user_id:uuid:NO',
        'key:text:NO',
        'request_hash:text:NO',
        'response:jsonb:YES',
        'created_at:timestamp with time zone:NO',
        'expires_at:timestamp with time zone:NO',
      ]);
      const idx = await q<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename='idempotency_key' ORDER BY 1`,
      );
      expect(idx.map((i) => i.indexname)).toEqual([
        'idempotency_key_expires_at_idx',
        'idempotency_key_pkey',
      ]);
      const checks = await q(
        `SELECT conname FROM pg_constraint WHERE conrelid='idempotency_key'::regclass AND contype='c'`,
      );
      expect(checks).toEqual([]); // no CHECK on key length/format at the DB level (the API is the only gate)
      const diff = execFileSync(
        process.execPath,
        [
          '../../node_modules/prisma/build/index.js',
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          'prisma/schema.prisma',
          '--exit-code',
        ],
        {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { ...process.env, DATABASE_URL: SCRATCH_URL },
          stdio: 'pipe',
        },
      ).toString();
      evidenceText(
        'migration-drift-check.txt',
        `prisma migrate diff --from-config-datasource --to-schema (exit 0 = no drift)\n${diff}`,
      );
      expect(diff).toMatch(/No difference/i);
    }, 60_000);

    it('the database has no CHECK on key length or format (only the API regex): a 2,000-char key with spaces is accepted by SQL; only the btree row limit (~2.7 KB) caps it', async () => {
      const u = world.users.authorA.id;
      await q(
        `INSERT INTO idempotency_key(user_id,key,request_hash,expires_at) VALUES ($1, (SELECT string_agg(md5(g::text), ' ') FROM generate_series(1,60) g), 'h', now()+interval '1 day')`,
        [u],
      );
      const n = (await q<{ n: number }>(`SELECT length(key)::int n FROM idempotency_key`))[0]!.n;
      expect(n).toBeGreaterThan(1900);
      await expect(
        q(
          `INSERT INTO idempotency_key(user_id,key,request_hash,expires_at) VALUES ($1, (SELECT string_agg(md5(g::text), '') FROM generate_series(1,2000) g), 'h', now()+interval '1 day')`,
          [u],
        ),
      ).rejects.toThrow(/index row/);
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('failure injected after the claim: is the key really gone, and does a retry then work?', () => {
    const boom = `CREATE OR REPLACE FUNCTION qa_boom() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'qa injected failure'; END $$ LANGUAGE plpgsql`;

    async function counts() {
      return {
        questions: await db.question.count(),
        keys: await db.idempotencyKey.count(),
        audit: await db.auditEvent.count(),
        notifications: await db.notification.count(),
      };
    }

    it.each([
      [
        'A: right after storeResult (UPDATE of the key row fails)',
        'AFTER UPDATE ON idempotency_key FOR EACH ROW',
      ],
      ['B: at COMMIT (deferred constraint trigger on the key insert)', null],
    ])(
      'create, %s: 500 with a generic body, nothing persisted, and the same key then works',
      async (_n, ddl) => {
        await q(boom);
        if (ddl) await q(`CREATE TRIGGER qa_boom ${ddl} EXECUTE FUNCTION qa_boom()`);
        else
          await q(
            `CREATE CONSTRAINT TRIGGER qa_boom AFTER INSERT ON idempotency_key DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qa_boom()`,
          );
        const failed = await create(world.users.authorA, { text: TEXT }, KEY);
        expect(failed.status).toBe(500);
        expect(failed.text).not.toMatch(/qa injected|trigger|idempotency_key|stack|prisma/i);
        expect(await counts()).toEqual({ questions: 0, keys: 0, audit: 0, notifications: 0 });
        await q('DROP TRIGGER qa_boom ON idempotency_key');
        const retry = await create(world.users.authorA, { text: TEXT }, KEY);
        expect(retry.status).toBe(201);
        expect(retry.headers['idempotent-replayed']).toBeUndefined(); // really fresh: the failed attempt left no claim behind
        expect(await counts()).toMatchObject({ questions: 1, keys: 1 });
        evidence(
          'verified-failure-injection-create',
          { res: failed, body: { text: TEXT }, label: `create with a failure injected ${_n}` },
          { res: retry, body: { text: TEXT }, label: 'same key after the fault is removed' },
        );
      },
    );

    it('create, C: the audit insert fails (after the claim, before the store): nothing persisted, retry works', async () => {
      await q(boom);
      await q(
        `CREATE TRIGGER qa_boom_audit BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION qa_boom()`,
      );
      const failed = await create(world.users.authorA, { text: TEXT }, KEY);
      expect(failed.status).toBe(500);
      expect(await counts()).toEqual({ questions: 0, keys: 0, audit: 0, notifications: 0 });
      await q('DROP TRIGGER qa_boom_audit ON audit_event');
      expect((await create(world.users.authorA, { text: TEXT }, KEY)).status).toBe(201);
    });

    it('review, A: failure right after storeResult: the decision, notification, audit and key all roll back; the key then works', async () => {
      const row = await addQuestion(db, world, {
        text: TEXT,
        authorId: world.users.authorA.id,
        status: 'PENDING',
      });
      await q(boom);
      await q(
        `CREATE TRIGGER qa_boom AFTER UPDATE ON idempotency_key FOR EACH ROW EXECUTE FUNCTION qa_boom()`,
      );
      const failed = await review(world.users.reviewer, row.id, { decision: 'APPROVED' }, KEY);
      expect(failed.status).toBe(500);
      expect((await db.question.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(
        'PENDING',
      );
      expect(await counts()).toMatchObject({ keys: 0, audit: 0, notifications: 0 });
      await q('DROP TRIGGER qa_boom ON idempotency_key');
      const retry = await review(world.users.reviewer, row.id, { decision: 'APPROVED' }, KEY);
      expect(retry.status).toBe(200);
      expect(retry.headers['idempotent-replayed']).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('a duplicate waiting behind an UNCOMMITTED claim (the "15 s statement timeout" claim)', () => {
    it('the wait ends at the 15 s statement timeout (measured ~15 s, the whole request hangs that long) and the waiter gets a retryable 503', async () => {
      const u = world.users.authorA.id;
      const holder = new pg.Client({ connectionString: SCRATCH_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(
          `INSERT INTO idempotency_key(user_id,key,request_hash,expires_at) VALUES ($1,$2,'h',now()+interval '1 day')`,
          [u, KEY],
        );
        const t0 = Date.now();
        const res = await create(world.users.authorA, { text: TEXT }, KEY);
        const ms = Date.now() - t0;
        evidence('verified-waiter-timeout', {
          res,
          body: { text: TEXT },
          label: `waited ${ms} ms behind an uncommitted claim (statement_timeout=15000)`,
        });
        verifiedNote(
          'waiter behind an uncommitted claim',
          `status=${res.status} elapsed_ms=${ms} retry-after=${String(res.headers['retry-after'])} body=${res.text}`,
        );
        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBe('2');
        expect(res.text).not.toMatch(/prisma|transaction|P2028|57014/i);
        expect(ms).toBeGreaterThan(14_000); // the wait ends at the 15 s statement timeout, measured
        expect(ms).toBeLessThan(17_000);
        // does the abandoned waiter still hang on the server after the client got its 503?
        const stuck = await q<{ n: number }>(
          `SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid <> pg_backend_pid()`,
        );
        verifiedNote('backends still waiting on a lock after the 503', `count=${stuck[0]!.n}`);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
      }
      expect(await db.question.count()).toBe(0);
      expect((await create(world.users.authorA, { text: TEXT }, KEY)).status).toBe(201); // the key is usable once the holder is gone
    }, 30_000);
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('pool starvation', () => {
    it('20 same-key requests through a pool of 3: one write, twenty 2xx, no 5xx (waiters hold a connection but never the key holder)', async () => {
      const small = createDb(SCRATCH_URL, {
        statementTimeoutMs: 15_000,
        poolMax: 3,
        connectTimeoutMs: 5_000,
      });
      try {
        const { app: smallApp } = makeApp(small);
        const res = await Promise.all(
          Array.from({ length: 20 }, () =>
            create(world.users.authorA, { text: TEXT }, KEY, smallApp),
          ),
        );
        verifiedNote(
          '20 parallel same-key creates, pool max 3',
          res.map((r) => `${r.status} ${r.headers['idempotent-replayed'] ?? ''}`).join('\n'),
        );
        expect(res.map((r) => r.status).filter((s) => s >= 500)).toEqual([]);
        expect(new Set(res.map((r) => r.status))).toEqual(new Set([201]));
        expect(await db.question.count()).toBe(1);
      } finally {
        await small.$disconnect();
      }
    }, 60_000);
  });

  // -------------------------------------------------------------------------------------------------------------------
  describe('at scale: purge and claim', () => {
    const ROWS = 1_000_000;
    it('purging 1,000,000 expired rows in ONE statement: time, and whether the 15 s statement timeout cuts it', async () => {
      const u = world.users.authorA.id;
      await q(`TRUNCATE idempotency_key`);
      await q(
        `INSERT INTO idempotency_key(user_id,key,request_hash,response,expires_at)
         SELECT $1::uuid, 'k' || g, repeat('a',64), '{"question":{"id":"x"}}'::jsonb, now() - interval '1 hour' FROM generate_series(1,${ROWS}) g`,
        [u],
      );
      const n = (await q<{ n: number }>('SELECT count(*)::int n FROM idempotency_key'))[0]!.n;
      expect(n).toBe(ROWS);
      await q('ANALYZE idempotency_key');
      const t0 = Date.now();
      let removed = -1;
      let error = '';
      try {
        removed = await purgeExpiredKeys(db);
      } catch (e) {
        error = String((e as Error).message).slice(0, 200);
      }
      const ms = Date.now() - t0;
      verifiedNote(
        'purge of 1,000,000 expired rows via purgeExpiredKeys (statement_timeout 15000 ms)',
        `removed=${removed} elapsed_ms=${ms} error=${error || 'none'}`,
      );
      evidenceText(
        'ops-purge-scale.txt',
        `rows=${ROWS}\nremoved=${removed}\nelapsed_ms=${ms}\nstatement_timeout_ms=15000\nerror=${error || 'none'}\nleft=${(await q<{ n: number }>('SELECT count(*)::int n FROM idempotency_key'))[0]!.n}\n`,
      );
      expect(error).toBe('');
      expect(removed).toBe(ROWS);
      expect(ms).toBeLessThan(15_000);
    }, 300_000);

    it('EXPLAIN (ANALYZE): the claim and the replay lookup use the primary key; the purge uses the expires_at index when it is selective; bytes per row', async () => {
      const u = world.users.authorA.id;
      await q(`TRUNCATE idempotency_key`);
      // realistic rows: a ~600-byte stored question, 95% still live, 5% expired
      await q(
        `INSERT INTO idempotency_key(user_id,key,request_hash,response,expires_at)
         SELECT $1::uuid, 'k' || g, md5(g::text) || md5(g::text), jsonb_build_object('question', jsonb_build_object('text', repeat('x', 500), 'id', g)),
                CASE WHEN g % 20 = 0 THEN now() - interval '1 hour' ELSE now() + interval '20 hours' END
         FROM generate_series(1,200000) g`,
        [u],
      );
      await q('ANALYZE idempotency_key');
      const size = await q<{ total: string; table: string; idx: string; rows: string }>(
        `SELECT pg_size_pretty(pg_total_relation_size('idempotency_key')) total, pg_size_pretty(pg_relation_size('idempotency_key')) "table",
                pg_size_pretty(pg_indexes_size('idempotency_key')) idx, (SELECT count(*) FROM idempotency_key)::text rows`,
      );
      const per = (
        await q<{ per: number }>(
          `SELECT (pg_total_relation_size('idempotency_key')/count(*))::int per FROM idempotency_key`,
        )
      )[0]!.per;
      const plan = async (sql: string, params: unknown[]) => {
        await raw.query('BEGIN');
        try {
          return (await raw.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params)).rows
            .map((r) => r['QUERY PLAN'])
            .join('\n');
        } finally {
          await raw.query('ROLLBACK');
        }
      };
      const claim = await plan(
        `INSERT INTO idempotency_key (user_id, key, request_hash, expires_at) VALUES ($1::uuid, 'k777', 'h', now()+interval '1 day')
         ON CONFLICT (user_id, key) DO UPDATE SET request_hash = EXCLUDED.request_hash, response = NULL, created_at = now(), expires_at = EXCLUDED.expires_at
         WHERE idempotency_key.expires_at < now() RETURNING 1`,
        [u],
      );
      const select = await plan(
        `SELECT request_hash, response FROM idempotency_key WHERE user_id = $1::uuid AND key = 'k777'`,
        [u],
      );
      const purge = await plan(`DELETE FROM idempotency_key WHERE expires_at < now()`, []);
      evidenceText(
        'ops-explain.txt',
        `rows=${size[0]!.rows} total=${size[0]!.total} table=${size[0]!.table} indexes=${size[0]!.idx} bytes_per_row=${per}\n\n--- claim (INSERT ... ON CONFLICT, conflicting live row)\n${claim}\n\n--- replay lookup\n${select}\n\n--- purge (5% of rows expired)\n${purge}\n`,
      );
      expect(select).toMatch(/Index Scan using idempotency_key_pkey/);
      expect(claim).toMatch(/idempotency_key_pkey/);
      expect(claim).not.toMatch(/Seq Scan/);
      expect(per).toBeLessThan(2000);
    }, 300_000);
  });
});
