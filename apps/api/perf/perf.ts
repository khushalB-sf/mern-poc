/**
 * Query performance harness (T-28). Measures the REAL search code, not a copy of its SQL.
 *
 *   createdb qb_perf10k && DATABASE_URL=.../qb_perf10k npx prisma migrate deploy
 *   DATABASE_URL=.../qb_perf10k npm run seed -w @qb/api          # about 1,840 questions: the seed's vocabulary runs out there
 *   DATABASE_URL=.../qb_perf10k npm run perf -w @qb/api -- --grow=10000 [--runs=100 --plans=plans.txt]
 *
 * Why --grow: the seed refuses to store two identical questions and its templates only make ~1,840 distinct ones,
 * so it cannot build a bigger table. --grow clones live APPROVED rows (and their tags) with a unique suffix and a
 * later created_at, until the table has that many rows, then runs ANALYZE so the planner sees real statistics.
 * Clones are near-duplicates of their originals, which is harmless for the page/search queries (they are measured
 * on selectivity and ordering) but makes the trigram duplicate check an upper bound: say so when you quote it.
 *
 * Two kinds of number come out, and they answer different questions:
 *   1. EXPLAIN (ANALYZE, BUFFERS)  "what did Postgres do, and how long did the statement take inside the database?"
 *   2. wall-clock p50/p95/p99      "how long did the whole function take, as the API would experience it?"
 *
 * How it captures the exact SQL: searchQuestions() takes a database handle and calls `$queryRaw` on it. We hand it
 * a stand-in handle whose `$queryRaw` re-runs the very same statement prefixed with EXPLAIN. So the plan we print
 * is the plan of the statement the API really sends, and it cannot drift from the code.
 *
 * Safety: refuses to run unless the database name contains `_perf` (e.g. qb_perf10k), so it can never be pointed at real data.
 */
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config/env.js';
import { questionCursor } from '../src/http/cursor.js';
import { createDb, type Db, type Queryable } from '../src/db/prisma.js';
import { Prisma } from '../src/generated/prisma/client.js';
import {
  findSimilarQuestions,
  searchQuestions,
  type Actor,
  type SearchFilters,
} from '../src/modules/questions/question.repo.js';
import { resolveTagGroups } from '../src/modules/tags/tags.js';

const arg = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const RUNS = Number(arg('runs') ?? 100);
const WARMUP = 20; // enough to open the pool's connections and warm Postgres' cache before we time anything

const config = loadConfig();
const dbName = new URL(config.DATABASE_URL).pathname.slice(1);
if (!dbName.includes('_perf')) {
  throw new Error(`Refusing to run: database "${dbName}" does not contain _perf (see the header).`);
}
const db: Db = createDb(config.DATABASE_URL);

/** A handle that, instead of running the main SELECT, runs EXPLAIN ANALYZE on it and keeps the plan. */
function explainHandle(plans: string[]): Queryable {
  const handle = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const statement = Prisma.sql(strings, ...values);
      // The row-count query has no ORDER BY; the page query always does. Only the page query is interesting.
      if (!/ORDER BY/.test(statement.sql)) return [];
      const rows = await db.$queryRaw<{ 'QUERY PLAN': string }[]>(
        Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${statement}`,
      );
      plans.push(...rows.map((r) => r['QUERY PLAN']));
      return []; // no rows: the caller ends up with an empty page, which is fine, we only wanted the plan
    },
  };
  return handle as unknown as Queryable;
}

/** Clone approved rows until `target` rows exist, then ANALYZE. Does nothing if the table is already that big. */
async function growTo(target: number) {
  const have = await db.question.count();
  if (have >= target) return;
  const need = target - have;
  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`
        CREATE TEMP TABLE clone ON COMMIT DROP AS
        SELECT q.id AS old_id, gen_random_uuid() AS new_id, n
        FROM question q, generate_series(1, ${Math.ceil(need / have) + 1}::int) n
        WHERE q.status = 'APPROVED' AND q.deleted_at IS NULL
        ORDER BY n, q.id
        LIMIT ${need}::int`;
      await tx.$executeRaw`
        INSERT INTO question (id, "text", answer_notes, author_id, department_id, status, created_at, updated_at)
        SELECT c.new_id, q."text" || ' (variant ' || c.n || ')', q.answer_notes, q.author_id, q.department_id,
               q.status, q.created_at + c.n * interval '1 day', q.created_at + c.n * interval '1 day'
        FROM clone c JOIN question q ON q.id = c.old_id`;
      await tx.$executeRaw`
        INSERT INTO question_tag (question_id, tag_id)
        SELECT c.new_id, qt.tag_id FROM clone c JOIN question_tag qt ON qt.question_id = c.old_id`;
    },
    { timeout: 120_000 },
  );
  await db.$executeRaw`ANALYZE question`;
  await db.$executeRaw`ANALYZE question_tag`;
  console.log(
    `grew ${dbName} from ${have} to ${await db.question.count()} questions, then ANALYZE\n`,
  );
}

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
const ms = (n: number) => n.toFixed(1);

async function actor(email: string): Promise<Actor> {
  const u = await db.appUser.findUniqueOrThrow({
    where: { email },
    select: { id: true, role: true },
  });
  return { id: u.id, role: u.role };
}

async function main() {
  const grow = arg('grow');
  if (grow) await growTo(Number(grow));
  const [total, restricted] = await Promise.all([
    db.question.count(),
    db.question.count({ where: { departmentId: { not: null } } }),
  ]);
  console.log(`database ${dbName}: ${total} questions (${restricted} department-restricted)\n`);

  const admin = await actor('priya.sharma@mailinator.com');
  const reader = await actor('emma.brooks@mailinator.com'); // read-only, one department
  const react = await resolveTagGroups(db, ['technology:react']);

  const base = { tagGroups: [], limit: 20, offset: 0 } satisfies Partial<SearchFilters>;

  // Cursors for the same positions the offset scenarios reach, so offset and cursor can be compared like for like.
  // Deep position: the key of the row just before offset 9,980 (newest first, admin sees every live row).
  const [deepRow] = await db.$queryRaw<{ at: string; id: string }[]>`
    SELECT to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, q.id
    FROM question q WHERE q.deleted_at IS NULL
    ORDER BY q.created_at DESC, q.id DESC OFFSET ${9_979}::int LIMIT 1`;
  const deepCursor = deepRow ? { at: deepRow.at, id: deepRow.id } : undefined;
  // Keyword position: whatever the real first page of the search hands out as nextCursor.
  const firstKeywordPage = await searchQuestions(db, reader, { ...base, q: 'cache' });
  const keywordCursor = firstKeywordPage.nextCursor
    ? questionCursor.parse(firstKeywordPage.nextCursor)
    : undefined;
  const scenarios: { name: string; who: Actor; f: SearchFilters }[] = [
    { name: 'newest first (reader)', who: reader, f: { ...base } },
    { name: 'keyword "cache" (reader)', who: reader, f: { ...base, q: 'cache' } },
    {
      name: 'keyword + tag react (reader)',
      who: reader,
      f: { ...base, q: 'cache', tagGroups: react },
    },
    { name: 'tag react only (reader)', who: reader, f: { ...base, tagGroups: react } },
    // Offset cost needs a user who can SEE more than the offset (a reader sees ~70% of the rows), so use the admin.
    { name: 'page 1, offset 0 (admin)', who: admin, f: { ...base } },
    { name: 'deep page, offset 9980 (admin)', who: admin, f: { ...base, offset: 9_980 } },
    ...(deepCursor
      ? [
          {
            name: 'deep page, SAME position via cursor (admin)',
            who: admin,
            f: { ...base, cursor: deepCursor },
          },
        ]
      : []),
    {
      name: 'keyword "cache", page 2 via offset 20 (reader)',
      who: reader,
      f: { ...base, q: 'cache', offset: 20 },
    },
    ...(keywordCursor
      ? [
          {
            name: 'keyword "cache", page 2 via cursor (reader)',
            who: reader,
            f: { ...base, q: 'cache', cursor: keywordCursor },
          },
        ]
      : []),
  ];

  const planLog: string[] = [];
  console.log('| Scenario | EXPLAIN exec ms | EXPLAIN plan ms | p50 ms | p95 ms | p99 ms |');
  console.log('|---|---|---|---|---|---|');
  for (const s of scenarios) {
    const plan: string[] = [];
    await searchQuestions(explainHandle(plan), s.who, s.f);
    const exec = /Execution Time: ([\d.]+) ms/.exec(plan.join('\n'))?.[1] ?? '?';
    const planning = /Planning Time: ([\d.]+) ms/.exec(plan.join('\n'))?.[1] ?? '?';

    for (let i = 0; i < WARMUP; i++) await searchQuestions(db, s.who, s.f);
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t = performance.now();
      await searchQuestions(db, s.who, s.f);
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    console.log(
      `| ${s.name} | ${exec} | ${planning} | ${ms(percentile(times, 50))} | ${ms(percentile(times, 95))} | ${ms(percentile(times, 99))} |`,
    );
    planLog.push(`### ${s.name}\n${plan.join('\n')}\n`);
  }

  // The duplicate check: the function forces the trigram index on (enable_seqscan=off) inside its transaction.
  const text = 'How would you design a rate limiter in Node.js?';
  for (let i = 0; i < WARMUP; i++) await findSimilarQuestions(db, reader, text, 0.6);
  const dup: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    await findSimilarQuestions(db, reader, text, 0.6);
    dup.push(performance.now() - t);
  }
  dup.sort((a, b) => a - b);
  console.log(
    `\nduplicate check (trigram, index forced): p50 ${ms(percentile(dup, 50))} ms, p95 ${ms(percentile(dup, 95))} ms, p99 ${ms(percentile(dup, 99))} ms (n=${RUNS})`,
  );

  const out = arg('plans');
  if (out) {
    writeFileSync(out, planLog.join('\n'));
    console.log(`\nfull plans written to ${out}`);
  }
}

try {
  await main();
} finally {
  await db.$disconnect();
}
