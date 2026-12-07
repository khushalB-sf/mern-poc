import type { MindMapData } from './MindMap';

// The app seen through the "React to Full Stack 201" path: for each of the 43 modules, how much of it this repository
// really does, where, and what is missing. A test keeps this honest: every evidence path must exist, every module must
// be listed once with the title the API's catalogue uses, and every row that is not Built must name the task that closes it.
//
// Status key (a module is Built only when EVERY topic of the module is covered or does not apply):
//   Built           covered, with evidence
//   Partly          at least one topic is covered and at least one is missing (the note says which)
//   Planned         nothing built yet
//   Not applicable  this project does not use it

export type Status201 = 'Built' | 'Partly' | 'Planned' | 'Not applicable';

export interface Module201 {
  id: string;
  /** 1, 2 or 3: derived from the id. */
  stage: 1 | 2 | 3;
  title: string;
  status: Status201;
  /** Paths from the repository root. Each one must exist (tested). */
  evidence: string[];
  /** What is covered, and what is missing. */
  note: string;
  /** The Zoho task ids (T-xx) that close the gap. Required for everything that is not Built or Not applicable. */
  tasks: string[];
}

export const STAGES_201 = [
  { stage: 1, title: 'Build the application half', ids: 16 },
  { stage: 2, title: 'Ship it and support it', ids: 18 },
  { stage: 3, title: 'Design it', ids: 9 },
] as const;

const m = (
  id: string,
  title: string,
  status: Status201,
  evidence: string[],
  note: string,
  tasks: string[] = [],
): Module201 => ({
  id,
  stage: Number(id[0]) as 1 | 2 | 3,
  title,
  status,
  evidence,
  note,
  tasks,
});

const API = 'apps/api/';
const SRC = `${API}src/`;
const TEST = `${API}test/`;

export const MODULES_201: Module201[] = [
  // ---- Stage 1 ----
  m(
    '1.1',
    'The server as a runtime',
    'Partly',
    [`${SRC}server.ts`, `${SRC}http/rateLimit.ts`],
    'Graceful shutdown (drain connections, then exit after 10 s) is built, and the in-process rate-limit counters are a known piece of shared per-process state. Not covered: worker threads, streams and backpressure, an event-loop lag metric.',
    ['T-37'],
  ),
  m(
    '1.2',
    'Project structure and configuration',
    'Partly',
    [`${SRC}config/env.ts`, `${TEST}config.test.ts`, 'compose.yaml'],
    'A typed, Zod-checked config loader that refuses to start on a bad or placeholder value, feature folders, and Docker Compose for local dependencies. Only the question tables have an enforced module boundary.',
    ['T-37'],
  ),
  m(
    '1.3',
    'HTTP as an author',
    'Partly',
    [
      `${SRC}docs/openapi.ts`,
      `${SRC}http/csrf.ts`,
      `${SRC}modules/auth/cookies.ts`,
      `${TEST}contract.test.ts`,
      `${TEST}department.removed.test.ts`,
      'docs/runbook-migrations.md',
    ],
    'OpenAPI with a contract test, an Origin check, SameSite cookies and payload limits. A contract change (the department rename) was done without breaking callers: both names, a Deprecation header, then removal. Missing: ETag and caching headers (everything is no-store), API versioning and a generated client.',
    ['T-31'],
  ),
  m(
    '1.4',
    'Routing and middleware',
    'Partly',
    [`${SRC}http/app.ts`, `${SRC}http/rateLimit.ts`, `${SRC}http/redisStore.ts`],
    'Sub-routers per resource, rate limiting (per user, per address, optional Redis store) and strict body parsing. The request id is made by the server, so it does not yet carry a correlation id from the browser.',
    ['T-39'],
  ),
  m(
    '1.5',
    'Application architecture',
    'Built',
    [
      `${SRC}modules/questions/routes.ts`,
      `${SRC}modules/questions/service.ts`,
      `${SRC}modules/questions/question.repo.ts`,
      `${SRC}http/app.ts`,
    ],
    'Routes, then a service, then a repository. Rules live in the service; the database (passed in, so a test can use a real one) enforces what it can. A test fails if any other file touches the question tables.',
  ),
  m(
    '1.6',
    'Relational data and SQL',
    'Partly',
    [`${API}prisma/schema.prisma`, `${SRC}modules/questions/question.repo.ts`, 'docs/perf.md'],
    'Hand-written SQL, full-text and trigram indexes, query plans read and recorded, N+1 queries avoided. The connection pool size is the driver default and has not been tuned.',
    ['T-44'],
  ),
  m(
    '1.7',
    'Migrations',
    'Built',
    [
      `${API}prisma/migrations`,
      `${API}docker-migrate.sh`,
      `${API}scripts/migration-check.ts`,
      'docs/runbook-migrations.md',
      'compose.yaml',
      'deploy/deploy.sh',
      `${TEST}deploy.script.test.ts`,
    ],
    'Ordered, checksummed SQL migrations including backfills, run by a one-shot job before the API starts. A real expand-and-contract drill (the client to department API rename, T-32), a runbook (reversible vs forward-only, a migration that fails halfway, deploy order) and a CI check that applies the next migrations to a database that has rows. The deploy script runs the migrate image of the new tag first and stops the rollout if it fails (drilled with a migration that divides by zero: the old version kept serving).',
  ),
  m(
    '1.8',
    'Transactions and concurrency',
    'Built',
    [
      `${SRC}modules/questions/service.ts`,
      `${TEST}concurrency.test.ts`,
      `${TEST}duplicates.concurrency.test.ts`,
      `${TEST}race.ts`,
      `${TEST}concurrency.questions.test.ts`,
      `${TEST}concurrency.deadlock.test.ts`,
      `${TEST}concurrency.partial-failure.test.ts`,
      `${TEST}isolation.test.ts`,
      'docs/concurrency.md',
      'docs/two-tabs-spec.md',
    ],
    'Every write runs at READ COMMITTED with explicit locks (a row, a list, an advisory lock, a fixed admin order) written down per write, an optimistic edit-conflict check, a race matrix run in both orders (it found and fixed five real races), a partial-failure matrix, a deadlock test shown to fail when the lock order is broken, and two-browser-tab journeys. Known limits, pinned by tests: an approval can land on text the reviewer never saw, and an edit that sends no version is last-write-wins.',
  ),
  m(
    '1.9',
    'Authentication',
    'Partly',
    [
      `${SRC}modules/auth/service.ts`,
      `${SRC}modules/auth/tokens.ts`,
      `${TEST}security.auth.test.ts`,
    ],
    'Own sign-in: Argon2id passwords, JWTs in httpOnly cookies, rotating refresh tokens with reuse detection, and sessions revoked on logout. No OAuth, OIDC or Entra ID.',
    ['T-35'],
  ),
  m(
    '1.10',
    'Authorization',
    'Built',
    [
      `${SRC}policy/index.ts`,
      `${SRC}policy/routes.ts`,
      `${SRC}modules/keys/keys.ts`,
      `${TEST}policy.matrix.test.ts`,
      `${TEST}policy.sweep.test.ts`,
      `${TEST}apikeys.test.ts`,
      'docs/permissions.md',
      'docs/spikes/rls.md',
      'docs/201/T-34-authorization-policy.md',
    ],
    'Every rule (roles, ownership, the data behind the visibility SQL, the key allowlist) is in one policy module, and a generated page shows what each role may do. A frozen 251-row table proves the move changed nothing; every route declares an access class and a sweep checks the wrong-department answers are byte-identical to "missing". Read-only API keys are hashed, revocable, audited and default-deny. Row-level security was spiked and deliberately left off (it bypasses for the current database role and made search 10 to 50 times slower).',
  ),
  m(
    '1.11',
    'Querying at scale',
    'Built',
    [
      `${SRC}http/cursor.ts`,
      `${SRC}modules/questions/question.repo.ts`,
      `${TEST}pagination.cursor.test.ts`,
      'docs/perf.md',
      'docs/201/T-30-cursor-pagination.md',
    ],
    'Full-text search, a stable id tiebreaker, and keyset (cursor) paging on the question list and the admin lists: the same deep page at 10,000 rows costs about 100x less work than by offset (docs/perf.md). The old offset parameter still works and is marked deprecated in the API reference only.',
  ),
  m(
    '1.12',
    'Time, money and locale',
    'Partly',
    [`${API}prisma/schema.prisma`, 'apps/web/src/shared/lib/format.ts'],
    'Every time column is timestamptz (stored in UTC) and shown in the viewer’s locale. There is no money in this app. Locale-aware sorting is not done.',
    ['T-38'],
  ),
  m(
    '1.13',
    'Audit trails',
    'Partly',
    [
      `${SRC}modules/audit/audit.repo.ts`,
      `${TEST}audit.immutable.test.ts`,
      `${TEST}audit.viewer.test.ts`,
    ],
    'Append-only (a trigger refuses UPDATE and DELETE), who, what, when and the change, an admin viewer and CSV export, kept apart from application logs. No retention policy.',
    ['T-36'],
  ),
  m(
    '1.14',
    'Testing on the server',
    'Built',
    [
      `${TEST}helpers.ts`,
      `${TEST}visibility.test.ts`,
      `${TEST}questions.write.test.ts`,
      `${TEST}pagination.cursor.test.ts`,
      `${API}stryker.config.json`,
      'docs/verification.md',
    ],
    'Tests against a real Postgres with no mocks, deterministic fixtures, denial and constraint-violation cases, a transaction rolled back by a forced failure, property tests, and mutation testing that proves the tests notice broken code.',
  ),
  m(
    '1.15',
    'Document databases',
    'Not applicable',
    [],
    'Postgres is the only database here. Revisit if a project uses MongoDB.',
  ),
  m(
    '1.16',
    'Caching fundamentals',
    'Planned',
    [`${SRC}http/redisStore.ts`],
    'Redis holds only the shared rate-limit counters, not a cache. Question search must never be cached across users: it would leak restricted questions.',
    ['T-50'],
  ),

  // ---- Stage 2 ----
  m(
    '2.1',
    'Logging',
    'Built',
    [
      `${SRC}http/app.ts`,
      `${SRC}http/trace.ts`,
      `${SRC}http/logging.ts`,
      `${TEST}trace.test.ts`,
      `${TEST}logging.test.ts`,
      'docs/observability.md',
      'docs/telemetry-exercise.md',
      'docs/201/T-39-correlation-and-tracing.md',
    ],
    "pino JSON logs with the server-made request id and the browser's trace id (a W3C traceparent) on every line, cookies, tokens and the raw header redacted, successful probes not logged (failures are), a reference shown on server errors, and a reproducible find-the-slow-request exercise with KQL. Log sampling is deliberately not built: one short line per request, and a sampled log can drop the one you need (the trace sampling that costs money is built).",
  ),
  m(
    '2.2',
    'Telemetry and tracing',
    'Built',
    [
      `${SRC}telemetry.ts`,
      `${SRC}spans.ts`,
      `${SRC}http/metrics.ts`,
      `${TEST}telemetry.exporter.test.ts`,
      `${TEST}spans.test.ts`,
    ],
    'Prometheus-style metrics, plus OpenTelemetry traces behind TELEMETRY=azure (off by default): http, pg and two custom spans (counts, never text), the query string scrubbed, sampling by our own rate limit, a shutdown flush that cannot crash the service. Proved on the built API against a fake ingestion endpoint; NOT against a real Azure workspace.',
  ),
  m(
    '2.3',
    'Health checks and alerting',
    'Partly',
    [`${SRC}http/app.ts`, `${TEST}observability.test.ts`],
    'Liveness and readiness endpoints. No SLOs, alert rules or runbooks.',
    ['T-40'],
  ),
  m(
    '2.4',
    'Resilience',
    'Built',
    [
      `${SRC}limits.ts`,
      `${SRC}db/prisma.ts`,
      `${SRC}db/transient.ts`,
      `${SRC}http/breaker.ts`,
      `${SRC}http/redisStore.ts`,
      `${TEST}budget.test.ts`,
      `${TEST}timeouts.test.ts`,
      `${TEST}breaker.test.ts`,
      `${TEST}shutdown.test.ts`,
      `${TEST}drill.test.ts`,
      'apps/web/test/retry.test.ts',
      'docs/201/T-41-resilience.md',
    ],
    'A bound on every wait (database connect 2 s, statement 15 s, nginx 30 s, browser 35 s, held in order by a test), a busy database answered with a 503, reads retried with jittered backoff and writes never, a circuit breaker so Redis being down costs nothing and the rate limit still holds per process, and graceful shutdown and two failure drills tested on the built API. Not built: retries of writes (T-42, idempotency keys), a bulkhead, alerting on the breaker (T-40). The Redis recovery was proved against a fake that speaks the protocol, not a real Redis; nginx and Docker settings were not run.',
  ),
  m(
    '2.5',
    'Idempotency',
    'Built',
    [
      `${SRC}http/idempotency.ts`,
      `${SRC}maintenance.ts`,
      'apps/api/prisma/migrations/20261203100000_idempotency_key/migration.sql',
      `${TEST}idempotency.test.ts`,
      `${TEST}duplicates.concurrency.test.ts`,
      'apps/web/src/shared/hooks/useIdempotencyKey.ts',
      'apps/web/test/idempotency.test.tsx',
      'apps/web/e2e/idempotency.spec.ts',
      'docs/201/T-42-idempotency-keys.md',
    ],
    'Confirmed first: without a key, a retry of a create that succeeded is refused as a duplicate of itself. Now POST /questions and the review POST take an optional Idempotency-Key, claimed in the same transaction as the work: a retry is answered by re-reading what the first attempt made (so it is refused like any request if the caller may no longer see it), the same key with another request is a 422, a refused request gives the key back, and five concurrent identical requests write once. The browser keeps one key per request in sessionStorage (it survives a reload, and a second tab has its own), and retries these two writes (and no others) after a lost reply; a browser journey loses the reply on purpose. Not built: keys on edit and delete, a configurable lifetime, a purge scheduler beyond the existing six-hourly timer (T-45).',
  ),
  m(
    '2.6',
    'Security',
    'Partly',
    [
      'docs/06-security-review.md',
      `${TEST}security.input.test.ts`,
      `${TEST}security.http.test.ts`,
      'apps/web/test/security.xss.test.tsx',
      '.github/workflows/ci.yml',
      '.github/dependabot.yml',
      `${TEST}deploy.defaults.test.ts`,
      'docs/201/T-43-security-architecture.md',
    ],
    'A red-team pass whose findings were fixed and kept as tests: injection, CSRF, XSS, headers and access control. Now also in the pipeline: gitleaks over the whole git history, Trivy on the three images (fails on a fixable CRITICAL, reports HIGH) and Dependabot. The first image scan found two real CRITICALs that were not in our lockfile (npm bundled in the Node image, an Alpine package in the nginx image); both are fixed. No published demo password is the default of anything: seeding without writing one down is refused. All green on the first GitHub run (PR #12). Missing: a secret manager with a managed identity and a rotation drill (secrets are in .env and compose environment variables, accepted for local use), failing on HIGH, signed images or build provenance, action versions pinned by commit.',
    ['T-47'],
  ),
  m(
    '2.7',
    'Performance',
    'Partly',
    ['docs/perf.md', `${SRC}modules/questions/question.repo.ts`],
    'Query plans and timings re-measured at 5,000 and 10,000 rows with a repeatable harness (npm run perf, scratch databases only). Single client, warm cache, cloned data: there is still no load test.',
    ['T-44'],
  ),
  m(
    '2.8',
    'Background processing and messaging',
    'Built',
    [
      `${SRC}queue.ts`,
      `${SRC}worker.ts`,
      `${SRC}modules/questions/service.ts`,
      `${TEST}jobs.queue.test.ts`,
      'compose.yaml',
      'docs/201/T-45-background-and-scheduled-work.md',
    ],
    'With REDIS_URL, approving or rejecting a question adds a BullMQ job after the review commits and the worker process writes the notification: a delivery that fails is retried five times with doubling delays, one that fails every time is copied to a dead-letter queue that is counted on /api/metrics and alerted on, and delivering the same job twice makes one row. If Redis is unreachable the API inserts the row directly, so a review never fails because of the queue. Run against a real Redis (not a fake), and every test was shown able to fail. Not built: a transactional outbox (a crash between the commit and the enqueue loses the notification; the decision and its notification no longer commit together), a tool to replay the dead-letter queue, a second kind of job, and Redis persistence or failover.',
  ),
  m(
    '2.9',
    'Scheduled and recurring work',
    'Built',
    [
      `${SRC}maintenance.ts`,
      `${SRC}worker.ts`,
      `${TEST}jobs.lock.test.ts`,
      `${TEST}jobs.run.test.ts`,
      `${TEST}jobs.schedule.test.ts`,
      'deploy/alerts/jobs.rules.yml',
      'docs/201/T-45-background-and-scheduled-work.md',
    ],
    'The three housekeeping jobs run in their own worker service, not in the API. A Postgres advisory lock held by a transaction keeps two instances from running one together, and a job_run row decides whether a job is due, so a second instance that arrives just after the first stands down. A worker that was down runs what is overdue once when it starts (twelve missed ticks are one run), a failure is written to the row without moving last-success, and the API reports last-success as a metric whose stale-job alert rule is unit-tested with promtool. Not built: an alert seen firing in a running Prometheus (this stack has none), a renewed lease for a job longer than five minutes, cron expressions, and per-job retry settings.',
  ),
  m(
    '2.10',
    'Docker',
    'Built',
    [
      `${API}Dockerfile`,
      'apps/web/Dockerfile',
      'compose.yaml',
      `${TEST}deploy.images.test.ts`,
      `${TEST}jobs.process.test.ts`,
    ],
    'Multi-stage builds, a non-root user, a one-shot migrate image, base images pinned by multi-arch digest (Dependabot keeps them current), a health check in the web image, images named IMAGE_REPO/<name>:<commit> and labelled with the commit, and all three scanned in CI (T-43). Building it all found two real faults: two services building one image name collided, and the T-45 worker exited on its own in the default stack (now a test).',
  ),
  m(
    '2.11',
    'CI/CD',
    'Partly',
    [
      '.github/workflows/ci.yml',
      '.github/workflows/deploy.yml',
      `${API}scripts/migration-check.ts`,
      'deploy/deploy.sh',
      'scripts/publish-images.sh',
      `${TEST}deploy.workflow.test.ts`,
      'docs/runbook-rollback.md',
    ],
    'Lint, type check, tests against Postgres and Redis, builds, a dependency audit, browser tests, image and secret scans and weekly mutation testing, plus a pull-request check that applies the next migrations to a database that has rows. New in T-46: the scanned images are pushed to GHCR tagged with the commit (a push to main only); a deploy script runs the migrate image first and stops the rollout if it fails; a deploy workflow promotes a published tag with production behind a required-reviewer environment; a rollback runbook says what a rollback does to the database. Drilled against a local registry (a failed migration, a worker that exits, a rollback). Not exercised: the publish and deploy workflows on GitHub, the approval prompt, and any real host. There is no deployment target in this repository.',
    ['T-47'],
  ),
  m(
    '2.12',
    'File processing and reporting',
    'Partly',
    [`${SRC}http/csv.ts`, `${SRC}modules/admin/audit.ts`],
    'A capped CSV export that neutralises spreadsheet formulas. No file upload, import or asynchronous reports.',
    ['T-48'],
  ),
  m(
    '2.13',
    'Notifications and email',
    'Partly',
    [`${SRC}modules/notifications/routes.ts`],
    'In-app notifications with read state that hold ids, not copies of the content. No email, preferences or digests.',
    ['T-49'],
  ),
  m(
    '2.14',
    'Real-time',
    'Planned',
    [],
    'Nothing is pushed to the browser; notifications are fetched.',
    ['T-49'],
  ),
  m(
    '2.15',
    'Webhooks and third-party integration',
    'Planned',
    [],
    'No outbound or inbound webhooks.',
    ['T-51'],
  ),
  m(
    '2.16',
    'Azure identity and secrets',
    'Planned',
    [`${SRC}config/env.ts`],
    'Secrets come from environment variables, and the API refuses placeholder secrets when cookies are secure. No managed identity or Key Vault.',
    ['T-35', 'T-47'],
  ),
  m(
    '2.17',
    'Azure compute and data',
    'Planned',
    ['compose.yaml'],
    'Runs on Docker Compose with a Postgres container. No Azure hosting.',
    ['T-47'],
  ),
  m(
    '2.18',
    'Azure storage and edge',
    'Planned',
    ['deploy/Caddyfile'],
    'An optional Caddy profile terminates TLS. No blob storage, CDN, gateway or private networking.',
    ['T-47'],
  ),

  // ---- Stage 3 ----
  m(
    '3.1',
    'Distributed systems',
    'Planned',
    ['docs/02-technology-selection.md'],
    'One process and one database. What breaks with three replicas (per-process rate limits, in-process jobs, clock skew on token expiry) is not yet written down.',
    ['T-52'],
  ),
  m(
    '3.2',
    'Event-driven architecture',
    'Planned',
    [],
    'No events or messaging; audit events are written directly in the same transaction.',
    ['T-52'],
  ),
  m(
    '3.3',
    'Data architecture',
    'Partly',
    ['docs/02-technology-selection.md', 'docs/03-architecture.md'],
    'Department visibility is enforced in the data tier and the decision is recorded, including why row-level security was deferred. No analytics separation or tenant-isolation alternatives written up.',
    ['T-52'],
  ),
  m(
    '3.4',
    'Scalability',
    'Planned',
    ['docs/perf.md'],
    'Not designed for scale-out yet: state is in the database, but rate limits and jobs are per process.',
    ['T-52'],
  ),
  m(
    '3.5',
    'Availability and disaster recovery',
    'Partly',
    ['scripts/backup.sh', 'scripts/restore.sh'],
    'Backup and restore scripts exist. No RTO or RPO, and a restore has not been rehearsed and timed.',
    ['T-52'],
  ),
  m(
    '3.6',
    'Security architecture',
    'Partly',
    [
      'docs/06-security-review.md',
      'docs/data-classification.md',
      `${TEST}security.docs.test.ts`,
      `${TEST}data.classification.test.ts`,
      `${TEST}retention.test.ts`,
      'docs/201/T-43-security-architecture.md',
    ],
    "A STRIDE threat model over eight trust boundaries (a diagram, a table per boundary, every mitigation naming a file or test, checked by a test), the ranked loopholes, and a classification of every column, log and backup with its retention and how it is erased (a test fails if a column is missing). Deleted users are restorable for 30 days and then anonymised; the audit trail records ids, not emails. Missing: the database layer of defence in depth (a least-privilege database role and row-level security: a spike only, docs/spikes/rls.md), removing emails from audit rows written before T-43 (the append-only trigger makes that the owner's decision), encrypted backups, admin MFA, and log retention (the platform's, not enforced here)",
    ['T-52'],
  ),
  m(
    '3.7',
    'Decomposition and integration',
    'Partly',
    ['docs/02-technology-selection.md', 'apps/web/src/features/how-it-works/decisions.ts'],
    'The modular-monolith choice is recorded with reasons and costs. No written comparison with microservices or a team-topology argument.',
    ['T-52'],
  ),
  m(
    '3.8',
    'Migration and modernization',
    'Planned',
    [],
    'There is no legacy system to migrate; a plan for importing existing question spreadsheets is not written.',
    ['T-52'],
  ),
  m(
    '3.9',
    'Trade-offs and leadership',
    'Partly',
    ['apps/web/src/features/how-it-works/decisions.ts', 'docs/02-technology-selection.md'],
    'More than fifty decisions recorded as chosen, why, instead of, and cost. No mentoring record or module estimate yet.',
    ['T-53'],
  ),
];

export const countByStatus = (): Record<Status201, number> => {
  const c: Record<Status201, number> = { Built: 0, Partly: 0, Planned: 0, 'Not applicable': 0 };
  for (const x of MODULES_201) c[x.status]++;
  return c;
};

/** The mind map for the 201 tab: counts per stage, built from the same rows as the table, so it cannot drift from it. */
export const mindMap201 = (): MindMapData => ({
  center: '201 path',
  branches: STAGES_201.map(({ stage, title }) => {
    const rows = MODULES_201.filter((x) => x.stage === stage);
    const n = (st: Status201) => rows.filter((x) => x.status === st).length;
    return {
      title: `Stage ${stage} · ${title}`,
      leaves: [
        { text: `Built ${n('Built')} of ${rows.length}` },
        { text: `Partly ${n('Partly')}` },
        { text: `Planned ${n('Planned')}` },
        ...(n('Not applicable') > 0 ? [{ text: `Not applicable ${n('Not applicable')}` }] : []),
      ],
    };
  }),
});
