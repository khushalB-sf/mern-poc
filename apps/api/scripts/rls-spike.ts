/**
 * T-34 subtask 4: a SPIKE (an experiment that answers questions; nothing here ships). Would Postgres row-level security
 * (RLS) be a worthwhile second lock behind the visibility rule in `src/policy` + `question.repo.ts`? (ADR-005 deferred it.)
 *
 *   DATABASE_URL=postgres://…@host/anydb npm run rls-spike -w @qb/api [-- --out=docs/spikes/rls-results.md]
 *
 * It creates ONE scratch database `qb_rlsspike_<time>` and three scratch roles `qb_rlsspike_<time>_*` on the server that
 * DATABASE_URL names, and drops all of them at the end (roles are server-wide, not per database, which is why it
 * says so). Nothing else is read or written. It refuses to run unless the names it is about to touch carry that prefix.
 *
 * The questions, each answered with a number or an observed result (not an opinion):
 *   1. Does RLS enforce anything for the role we connect as TODAY? (superuser / table owner bypass it)
 *   2. Is its answer the same as the application's rule? (compared with the real `searchQuestions`, 150 users)
 *   3. How does "who is asking" reach the database through a connection pool, and what goes wrong if it is set wrongly?
 *   4. What does it cost: query time at 10,000 rows, and the extra round trips per request?
 *   5. What would we have to change?
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { config } from 'dotenv';
import pg from 'pg';
import { createDb, type Db, type Queryable } from '../src/db/prisma.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { searchQuestions, type Actor } from '../src/modules/questions/question.repo.js';

config({ path: resolve(import.meta.dirname, '../../../.env'), quiet: true });
const API = resolve(import.meta.dirname, '..');
const PRISMA = resolve(API, '../../node_modules/prisma/build/index.js');
const server = process.env.DATABASE_URL;
if (!server)
  throw new Error(
    'DATABASE_URL is required (it names the server; the spike uses its own database)',
  );
const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

const stamp = Date.now();
const DB = `qb_rlsspike_${stamp}`;
const ROLE_OWNER = `qb_rlsspike_${stamp}_owner`; // owns the tables, not a superuser
const ROLE_APP = `qb_rlsspike_${stamp}_app`; // what the API would connect as: not the owner, not a superuser
for (const n of [DB, ROLE_OWNER, ROLE_APP])
  if (!n.startsWith('qb_rlsspike_')) throw new Error('refusing: not a scratch name');
const urlFor = (db: string, user?: string, password?: string) => {
  const u = new URL(server);
  u.pathname = `/${db}`;
  if (user) {
    u.username = user;
    u.password = password ?? 'spike';
  }
  return u.toString();
};
const out: string[] = [];
const say = (s = '') => {
  out.push(s);
  console.log(s);
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)]!;
const ms = (n: number) => n.toFixed(2);

/** The visibility rule again, in SQL, as an RLS policy. It is the SAME rule as src/policy `VISIBILITY` and `visible()`: written a second time. */
const POLICY = `
  -- Fail CLOSED: with no identity set, nothing is visible. (The first version of this policy lacked this line, and a request with
  -- no identity quietly became "a user with no grants" and saw every global approved question.)
  nullif(current_setting('app.role', true), '') IS NOT NULL
  AND deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM department dc WHERE dc.id = question.department_id AND dc.deleted_at IS NOT NULL)
  AND (
    current_setting('app.role', true) = 'ADMIN'
    OR (
      (question.department_id IS NULL OR EXISTS (
        SELECT 1 FROM department_grant g
        WHERE g.user_id = nullif(current_setting('app.user_id', true), '')::uuid AND g.department_id = question.department_id))
      AND (
        current_setting('app.role', true) = 'REVIEWER'
        OR question.status = 'APPROVED'
        OR (current_setting('app.role', true) = 'AUTHOR' AND question.author_id = nullif(current_setting('app.user_id', true), '')::uuid)
      )
    )
  )`;

async function main() {
  const admin = new pg.Client({ connectionString: urlFor('postgres') });
  await admin.connect();
  const dbs: Db[] = [];
  try {
    await admin.query(`CREATE DATABASE ${DB}`);
    const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
    await q(`CREATE ROLE ${ROLE_OWNER} LOGIN PASSWORD 'spike' NOSUPERUSER NOBYPASSRLS`);
    await q(`CREATE ROLE ${ROLE_APP} LOGIN PASSWORD 'spike' NOSUPERUSER NOBYPASSRLS`);
    // Migrations run as the DATABASE_URL user, the way a deploy does. The tables are then handed to the scratch owner.
    execFileSync(process.execPath, [PRISMA, 'migrate', 'deploy'], {
      cwd: API,
      env: { ...process.env, DATABASE_URL: urlFor(DB) },
      stdio: 'pipe',
    });
    const su = new pg.Client({ connectionString: urlFor(DB) });
    await su.connect();

    // ---- data: 25 departments, 150 users in every role, 10,000 questions (uses SQL only; ids are random, text unique)
    await su.query(`
      INSERT INTO department (id, name) SELECT gen_random_uuid(), 'Dept ' || g FROM generate_series(1, 25) g;
      UPDATE department SET deleted_at = now() WHERE name IN ('Dept 24', 'Dept 25');
      INSERT INTO app_user (id, email, name, password_hash, role)
        SELECT gen_random_uuid(), 'u' || g || '@spike.test', 'User ' || g, 'x',
               (ARRAY['USER','USER','USER','AUTHOR','AUTHOR','REVIEWER','ADMIN'])[1 + g % 7]::"Role"
        FROM generate_series(1, 150) g;
      INSERT INTO department_grant (user_id, department_id)
        SELECT u.id, d.id FROM app_user u JOIN department d ON (abs(hashtext(u.id::text || d.id::text)) % 5 = 0) ON CONFLICT DO NOTHING;
      INSERT INTO question (id, text, answer_notes, author_id, department_id, status, created_at, updated_at)
        SELECT gen_random_uuid(), 'Spike question number ' || g || ' about ' || (ARRAY['indexes','caching','transactions','queues','testing'])[1 + g % 5],
               '', (SELECT id FROM app_user WHERE role IN ('AUTHOR','ADMIN') ORDER BY md5(g::text) LIMIT 1),
               CASE WHEN g % 5 = 0 THEN NULL ELSE (SELECT id FROM department ORDER BY md5(g::text || 'd') LIMIT 1) END,
               (ARRAY['APPROVED','APPROVED','APPROVED','APPROVED','APPROVED','APPROVED','APPROVED','PENDING','PENDING','REJECTED'])[1 + g % 10]::"QuestionStatus",
               now() - (g || ' minutes')::interval, now()
        FROM generate_series(1, 10000) g;
      UPDATE question SET deleted_at = now() WHERE id IN (SELECT id FROM question ORDER BY id LIMIT 200);
      ANALYZE;`);
    await su.query(`
      ALTER TABLE question OWNER TO ${ROLE_OWNER};
      GRANT CONNECT ON DATABASE ${DB} TO ${ROLE_APP}, ${ROLE_OWNER};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE_APP}, ${ROLE_OWNER};
      GRANT USAGE ON SCHEMA public TO ${ROLE_APP}, ${ROLE_OWNER};`);
    const total = (
      await su.query('SELECT count(*)::int AS n FROM question WHERE deleted_at IS NULL')
    ).rows[0].n;
    const users = (await su.query(`SELECT id, role FROM app_user ORDER BY id`)).rows as {
      id: string;
      role: Actor['role'];
    }[];

    say('# RLS spike: results');
    say();
    say(
      `Scratch database \`${DB}\`: ${total} live questions of 10,000 rows, 25 departments (2 deleted), 150 users, Postgres ${(await su.query('SHOW server_version')).rows[0].server_version}.`,
    );
    say();

    // ================= 1. who bypasses RLS =================
    say('## 1. Does RLS enforce anything for the role we connect as?');
    say();
    await su.query(
      `ALTER TABLE question ENABLE ROW LEVEL SECURITY; CREATE POLICY question_read ON question FOR SELECT USING (${POLICY});`,
    );
    const count = async (connection: string, setup?: string) => {
      const c = new pg.Client({ connectionString: connection });
      await c.connect();
      try {
        if (setup) await c.query(setup);
        return (await c.query('SELECT count(*)::int AS n FROM question')).rows[0].n as number;
      } finally {
        await c.end();
      }
    };
    const asNobody = `SELECT set_config('app.user_id', '${users.find((u) => u.role === 'USER')!.id}', false), set_config('app.role', 'USER', false)`;
    const who = (
      await su.query(
        'SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super',
      )
    ).rows[0];
    const rows1: [string, number][] = [];
    rows1.push([
      `the migration/connection role today (\`${who.u}\`, superuser: ${who.super}), RLS on, set to a plain USER`,
      await count(urlFor(DB), asNobody),
    ]);
    rows1.push([
      'a non-superuser table OWNER, RLS on (no FORCE), set to a plain USER',
      await count(urlFor(DB, ROLE_OWNER), asNobody),
    ]);
    await su.query('ALTER TABLE question FORCE ROW LEVEL SECURITY');
    rows1.push([
      'the same owner after `FORCE ROW LEVEL SECURITY`',
      await count(urlFor(DB, ROLE_OWNER), asNobody),
    ]);
    await su.query('ALTER TABLE question NO FORCE ROW LEVEL SECURITY');
    rows1.push([
      'a non-owner, non-superuser role (`app`), set to a plain USER',
      await count(urlFor(DB, ROLE_APP), asNobody),
    ]);
    rows1.push([
      'the same `app` role with no identity set (the policy must fail CLOSED)',
      await count(urlFor(DB, ROLE_APP)),
    ]);
    say('| Connecting as | Rows it can count (of ' + total + ' live) |');
    say('|---|---|');
    for (const [k, v] of rows1) say(`| ${k} | **${v}** |`);
    say();
    say(
      "A superuser, and a table owner without `FORCE`, **bypass RLS entirely**: switching it on while the API connects as the database's first user (which is what `compose.yaml` does) would enforce nothing and look like it did. The API would need its own role.",
    );
    say();
    await su.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON question TO ${ROLE_APP}`);

    // ================= 2. equivalence with the application's rule =================
    say("## 2. Is the policy the same rule as the application's?");
    say();
    const appDb = createDb(urlFor(DB, ROLE_APP));
    const superDb = createDb(urlFor(DB));
    dbs.push(appDb, superDb);
    const sample = users;
    let mismatches = 0;
    for (const u of sample) {
      const actor: Actor = { id: u.id, role: u.role };
      const expected = (
        await searchQuestions(superDb, actor, { limit: 1, offset: 0, tagGroups: [] })
      ).total;
      // RLS alone decides: the application's predicate is neutralised by claiming ADMIN, and the session says who it really is.
      const viaRls = await appDb.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.user_id', ${u.id}, true), set_config('app.role', ${u.role}, true)`;
        return (
          await searchQuestions(
            tx,
            { id: u.id, role: 'ADMIN' },
            { limit: 1, offset: 0, tagGroups: [] },
          )
        ).total;
      });
      if (viaRls !== expected) mismatches++;
    }
    say(
      `${sample.length} users, every role: the number of questions the application's own rule lets them see, against the number RLS alone lets them see. **Mismatches: ${mismatches}.**`,
    );
    say();
    say(
      'The policy had to be written a second time, in SQL, by hand (see `POLICY` in this file). The two stay equal only because this check exists; change one and not the other and this is where it shows.',
    );
    say();

    // ================= 3. identity through the pool =================
    say('## 3. How the database learns who is asking');
    say();
    const poolOne = new pg.Pool({ connectionString: urlFor(DB, ROLE_APP), max: 1 });
    const alice = users.find((u) => u.role === 'ADMIN')!;
    const bob = users.find((u) => u.role === 'USER')!;
    const seen = async (id: string, role: string, local: boolean) => {
      const c = await poolOne.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.user_id', $1, $2), set_config('app.role', $3, $2)`, [
          id,
          local,
          role,
        ]);
        const n = (await c.query('SELECT count(*)::int AS n FROM question')).rows[0].n as number;
        await c.query('COMMIT');
        return n;
      } finally {
        c.release();
      }
    };
    const bare = async () => {
      const c = await poolOne.connect();
      try {
        return (await c.query('SELECT count(*)::int AS n FROM question')).rows[0].n as number;
      } finally {
        c.release();
      }
    };
    const aliceN = await seen(alice.id, alice.role, true);
    const bobN = await seen(bob.id, bob.role, true);
    const afterLocal = await bare();
    await seen(alice.id, alice.role, false); // session-level setting: the mistake
    const afterLeak = await bare();
    say('One connection shared by everyone (a pool of size 1), two users taking turns:');
    say();
    say('| Step | Rows seen |');
    say('|---|---|');
    say(`| admin, identity set transaction-locally (\`set_config(..., true)\`) | ${aliceN} |`);
    say(`| a plain USER next, on the same connection | ${bobN} |`);
    say(
      `| a request that forgot to set an identity, right after | **${afterLocal}** (fails closed: the setting vanished at COMMIT) |`,
    );
    say(
      `| after one request used the SESSION-level form (\`set_config(..., false)\`), a request that forgot to set one | **${afterLeak}** (the previous admin's identity leaked into it) |`,
    );
    say();
    say(
      'Only the transaction-local form is safe, and it needs a transaction on **every** request (Prisma: an interactive `$transaction`). A single code path that forgets it is not a bug that fails a test by accident: it is a cross-user leak that returns data.',
    );
    say();
    await poolOne.end();

    // ================= writes =================
    say('### A pitfall that does not announce itself: writes');
    say();
    const w = new pg.Client({ connectionString: urlFor(DB, ROLE_APP) });
    await w.connect();
    await w.query('BEGIN');
    await w.query(
      `SELECT set_config('app.user_id', $1, true), set_config('app.role', 'ADMIN', true)`,
      [alice.id],
    );
    const upd = await w.query(
      `UPDATE question SET answer_notes = 'x' WHERE id = (SELECT id FROM question WHERE deleted_at IS NULL LIMIT 1)`,
    );
    await w.query('ROLLBACK');
    await w.end();
    say(
      `With RLS on and a policy only for \`SELECT\`, an \`UPDATE\` by an admin affected **${upd.rowCount} rows, with no error**. RLS denies by default per command, so every write (and \`SELECT … FOR UPDATE\`, which our row locks use) needs its own policy, and a missing one looks like "nothing matched".`,
    );
    say();

    // ================= 4. cost =================
    say('## 4. What it costs');
    say();
    const runs = Number(arg('runs') ?? 150);
    const actors: Actor[] = [
      users.find((u) => u.role === 'USER')!,
      users.find((u) => u.role === 'AUTHOR')!,
      users.find((u) => u.role === 'REVIEWER')!,
      alice,
    ].map((u) => ({ id: u.id, role: u.role }));
    const time = async (fn: () => Promise<unknown>) => {
      for (let i = 0; i < 20; i++) await fn();
      const t: number[] = [];
      for (let i = 0; i < runs; i++) {
        const s = performance.now();
        await fn();
        t.push(performance.now() - s);
      }
      return { p50: median(t), p95: p95(t) };
    };
    const page = { limit: 20, offset: 0, tagGroups: [] as string[][] };
    const search = { ...page, q: 'transactions', tagGroups: [] as string[][] };
    say(
      `Wall clock of the real \`searchQuestions\` (one page of 20; and a keyword search), ${runs} runs after 20 warm-up runs, ms at the 50th / 95th percentile. Same machine, one client, warm cache: the numbers are for comparing the rows with each other, not for a capacity claim.`,
    );
    say();
    say(
      '| Role | Query | App rule only (today) | RLS only (identity set, app rule neutralised) | Both (defence in depth) |',
    );
    say('|---|---|---|---|---|');
    const explain = async (
      label: string,
      actor: Actor,
      filters: typeof page,
      withRls: boolean,
      both: boolean,
    ) => {
      const plans: string[] = [];
      await appDb.$transaction(async (tx) => {
        if (withRls)
          await tx.$executeRaw`SELECT set_config('app.user_id', ${actor.id}, true), set_config('app.role', ${actor.role}, true)`;
        const handle = {
          $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const st = Prisma.sql(strings, ...values);
            if (!/ORDER BY/.test(st.sql)) return [];
            const rows = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>(
              Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${st}`,
            );
            plans.push(...rows.map((r) => r['QUERY PLAN']));
            return [];
          },
        } as unknown as Queryable;
        await searchQuestions(
          handle,
          both || !withRls ? actor : { id: actor.id, role: 'ADMIN' },
          filters,
        );
      });
      return { label, plan: plans.join('\n') };
    };
    const planRows: { label: string; plan: string }[] = [];
    for (const actor of actors) {
      for (const [name, f] of [
        ['page', page],
        ['search', search],
      ] as const) {
        await su.query(`ALTER TABLE question DISABLE ROW LEVEL SECURITY`);
        const appOnly = await time(() => searchQuestions(appDb, actor, f));
        await su.query(`ALTER TABLE question ENABLE ROW LEVEL SECURITY`);
        const rlsOnly = await time(() =>
          appDb.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT set_config('app.user_id', ${actor.id}, true), set_config('app.role', ${actor.role}, true)`;
            return searchQuestions(tx, { id: actor.id, role: 'ADMIN' }, f);
          }),
        );
        const both = await time(() =>
          appDb.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT set_config('app.user_id', ${actor.id}, true), set_config('app.role', ${actor.role}, true)`;
            return searchQuestions(tx, actor, f);
          }),
        );
        say(
          `| ${actor.role} | ${name} | ${ms(appOnly.p50)} / ${ms(appOnly.p95)} | ${ms(rlsOnly.p50)} / ${ms(rlsOnly.p95)} | ${ms(both.p50)} / ${ms(both.p95)} |`,
        );
        if (actor.role === 'USER') {
          // One actor is enough to see WHY: the plan of each variant, for the page and for the search.
          await su.query(`ALTER TABLE question DISABLE ROW LEVEL SECURITY`);
          planRows.push(
            await explain(`${actor.role} ${name}, app rule only`, actor, f, false, false),
          );
          await su.query(`ALTER TABLE question ENABLE ROW LEVEL SECURITY`);
          planRows.push(await explain(`${actor.role} ${name}, RLS only`, actor, f, true, false));
          planRows.push(await explain(`${actor.role} ${name}, both`, actor, f, true, true));
        }
      }
    }
    say();

    // round trips
    const plain = await time(async () => appDb.$queryRaw`SELECT 1`);
    const inTx = await time(() =>
      appDb.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.user_id', ${alice.id}, true), set_config('app.role', 'ADMIN', true)`;
        return tx.$queryRaw`SELECT 1`;
      }),
    );
    say(
      `**The price of carrying identity, per request, with nothing else in it** (\`SELECT 1\`, ${runs} runs, local socket): ${ms(plain.p50)} ms plain, ${ms(inTx.p50)} ms inside a transaction that first sets the identity (\`BEGIN\`, \`set_config\`, the query, \`COMMIT\`: four round trips instead of one). Against a database on another host the difference is roughly three extra network round trips.`,
    );
    say();
    say('### The plans (EXPLAIN ANALYZE, BUFFERS)');
    say();
    for (const p of planRows) {
      say(`**${p.label}**`);
      say();
      say('```');
      const lines = p.plan.split('\n');
      say(lines.slice(0, 22).join('\n'));
      say(lines.filter((l) => /Planning Time|Execution Time/.test(l)).join('\n'));
      say('```');
      say();
    }
    await su.end();
  } finally {
    for (const d of dbs) await d.$disconnect().catch(() => undefined);
    // Drop in this order: the database first (it holds the objects the roles own), then the roles.
    await admin
      .query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
      .catch((e) => console.error('cleanup: database', e));
    await admin
      .query(`DROP ROLE IF EXISTS ${ROLE_APP}`)
      .catch((e) => console.error('cleanup: role', e));
    await admin
      .query(`DROP ROLE IF EXISTS ${ROLE_OWNER}`)
      .catch((e) => console.error('cleanup: role', e));
    await admin.end();
  }
  const file = arg('out');
  if (file) writeFileSync(resolve(process.cwd(), file), out.join('\n') + '\n');
}

await main();
