# T-45 · Background and scheduled work: run a job once, know when it stops, and move a side effect onto a queue

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 modules practised:** 2.8 *Background processing and messaging* (queue, worker, retries, dead-letter queue) and 2.9 *Scheduled and recurring work* (one runner, missed runs, noticing a stopped job).
**Branch:** `feat/T-45-background-and-scheduled-work` (cut from `dev`). **One commit per Zoho subtask**, in this order: (1) Postgres advisory lock so one instance runs each job, and a separate worker service → (2) a job-run record and a "last success" metric, with an alert rule → (3) missed runs: catch-up and overlap prevention → (4) notification creation moves to a BullMQ queue with a dead-letter queue.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions were written *before* the code. The sections after them (what changed from the plan, results, gotchas) are filled in as the work finishes.

## The problem in plain words

`apps/api/src/maintenance.ts` starts a `setInterval` inside the API process. It purges expired refresh tokens, purges expired idempotency keys and anonymises users deleted more than 30 days ago. That is fine for one process and wrong for two:

- **Run twice.** Two API replicas each own a timer, so each job runs twice per tick. The purges happen to be safe to repeat (that was designed in T-42 and T-43), but "safe to repeat" is luck, not a rule. A job that sends an email would send two.
- **Nobody notices when it stops.** If the timer throws, or the process is restarted every few hours so the six-hour timer never fires, nothing says so. The first sign is a table that has grown for a month.
- **Downtime loses runs.** A `setInterval` does not remember. If the process was down at the moment a job was due, the next run is six hours after the *restart*, not "now".
- **Slow work is inside the request.** Creating a notification is done inside the HTTP request that approves a question. Today that is one cheap `INSERT`, but the shape is wrong for anything slower (email, push): the caller waits for it and a failure of it fails the request.

## What the system does today (confirmed, not assumed)

Read from the code before deciding anything:

- `startMaintenance(db, logger)` in `maintenance.ts` is called from `main.ts` (the API process). It runs the three jobs once at start and then every six hours. The jobs take `(db, now)` and return how many rows they changed.
- The three jobs are idempotent: the purges delete rows older than a cutoff; `anonymiseDeletedUsers` selects only rows not yet anonymised, with `FOR UPDATE SKIP LOCKED`.
- `reviewQuestion` (`modules/questions/service.ts`) creates the notification with `tx.notification.create(...)` **inside the same transaction** as the review decision and the audit row. So today a decision without its notification cannot exist. Keep that in mind: moving it out of the transaction is a real trade-off (Decision 6).
- Redis is **optional** in this repo (`REDIS_URL` unset = in-memory rate limits). The rate-limit client uses a 250 ms command timeout (`http/redisStore.ts`).
- The API image has a fixed `ENTRYPOINT ["node", "dist/server.js"]`. There are three images and the pipeline scans all three (T-43).

## Decision 1: a Postgres advisory lock, taken *inside a transaction*, makes "one instance runs a job"

**What.** `pg_try_advisory_xact_lock(key)` where the key is a hash of the job's name. If it returns `false` another instance is running that job: skip it. The lock lives only as long as the transaction, so it cannot outlive a crashed process, and `xact` means it is released at commit or rollback with no `unlock` call to forget.

**Why a transaction and not a session lock (`pg_advisory_lock`).** Prisma uses a pool of connections. A session-level lock belongs to *one connection*; the `unlock` may be sent on another connection (a no-op), and the lock stays held until that first connection closes. The transaction-scoped lock cannot go wrong that way.

**How.** `runExclusive(db, name, fn)`: `db.$transaction(async (tx) => { got = SELECT pg_try_advisory_xact_lock(...); if (!got) return 'skipped'; await fn(); })`. The job itself runs with the normal `db`, not `tx`: the transaction is only the lease-holder, so a job that opens its own transaction (the anonymiser could one day) still works. Prisma's interactive transactions time out after 5 s by default; a purge can take longer, so the timeout is set on purpose (5 minutes) and written next to the number.

**Honest limit.** If a job outlives that timeout Prisma rolls the lease back and a second instance may start it while the first is still going. Five minutes is far above what these jobs take (measured in the results); the upgrade path is a heartbeat (a lease row that the job renews) and it is not built.

**What the lock does *not* prove.** A lock stops two runs *at the same moment*. It does not stop instance B running the job one second after instance A finished. "Once per tick" needs a record of when the job last succeeded: that is Decision 2. This is why commit 1 proves **mutual exclusion only**, and row 2.9 is not claimed as done until commit 2.

**Rejected.** *A leader-election library or Redis lock (Redlock)*: Redis is optional here and Postgres is already the thing every instance must reach. *A `job_lock` table with an `expires_at`*: more code, and you have to write the expiry and the clean-up that the transaction gives for free. *Only run maintenance in one designated replica (`RUN_JOBS=true` on one)*: correct but a config convention nobody can check, and it fails silently if that replica is the one that is down.

## Decision 2: the jobs move to a separate `worker` process, from the same image

**What.** A new entry file `apps/api/src/worker.ts` runs the jobs. The API stops calling `startMaintenance`. Compose gets a `worker` service built from the **same** image as `api` with `entrypoint: ["node", "dist/worker.js"]`. The worker serves no HTTP.

**Why.** Scaling the API for traffic should not multiply the housekeeping, and restarting the API on every deploy should not be what keeps jobs alive. The lock (Decision 1) is still what makes two *workers* safe, so the split is not what guarantees correctness, only what makes the common case boring.

**Same image, not a fourth image.** The pipeline scans, tags and ships three images (T-43). A fourth is more to scan for no gain: the worker is the same code with a different start command. The Dockerfile's `ENTRYPOINT` is fixed, and in compose `command:` would only append arguments to it, so the service overrides `entrypoint:`.

**No HTTP routes in the worker.** The authorization sweep (T-34) and the OpenAPI tests walk every route; a worker with its own server would be a second surface to keep in them. Its health is told from the outside by the "last success" metric (Decision 3), which the **API** exposes, because the thing that reports that the worker died must not be the worker.

**Rejected.** *A cron library (`node-cron`)*: it is a schedule parser; we need a lease and a record, not a parser. *A cron container (`ofelia`, Kubernetes CronJob) that runs the job once and exits*: the right shape at larger scale, and noted as the upgrade path; it needs infrastructure this repo does not have.

## Decision 3: every run leaves a row (`job_run`), and the API turns it into a metric

**What.** A small table, one row per job name: when it last started, last succeeded, last failed (with the error text), how long the last run took, how many rows it changed. (The planned `interval_seconds` column was dropped while writing it: the interval is a constant in the code, the metric reads it from there, and a second copy in the table could disagree with the first.) The runner reads it before a run (is the job due?) and writes it after.

**Why.** It answers three different questions with one fact: *did it run* (a human reads the row), *is it due* (the runner compares `last_success_at + interval` to now, which is what turns the lock into "once per tick" and what gives catch-up in Decision 4), and *has it stopped* (a metric computed from the same row).

**The metric is computed by the API, not the worker.** `job_last_success_timestamp_seconds{job}` and `job_interval_seconds{job}` are gauges filled at scrape time from `job_run`, on the API's existing `/metrics`. A dead worker cannot report that it is dead. A job that has **never** recorded anything still gets a series (value 0), so "the worker never started" and "the table is empty" look stale, not absent.

**The alert** is `time() - job_last_success_timestamp_seconds > 2 * job_interval_seconds` for five minutes: it is allowed to miss one run. The rule is in `deploy/alerts/jobs.rules.yml`, explained in `docs/observability.md`, and unit-tested with Prometheus's own `promtool test rules` (run in Docker, and in CI). This repo has no Prometheus in its compose stack, so the claim is "the rule is tested", not "we watched it fire in a running system".

**Classification.** A new table must be classified in `docs/data-classification.md` or `data.classification.test.ts` fails (T-43). `job_run` holds job names and counts, so its class is *none*. The error text is truncated and must not carry personal data: it is the error message of our own code, not a row's content, and the runner cuts it to 500 characters.

**Rejected.** *Pushing a "heartbeat" metric from the worker (Pushgateway)*: a second moving part and the dead worker problem again. *Logging "job ran" and alerting on the log line's absence*: works, but a log query is a weaker, slower statement of the same thing than a number you can graph.

## Decision 4: the loop ticks every minute and asks the table whether the job is due

**What.** Today: `setInterval(run, 6h)`. New: `setInterval(tick, 60 s)`. A tick, for each job: *(a)* if this process is already running it, skip (**overlap**); *(b)* read `job_run`; if `last_success_at + interval` is in the future, skip; *(c)* take the lock; *(d)* read the row **again** (instance A may have just finished); *(e)* run; *(f)* record.

**Why.** This is one rule that gives four properties:
- **One run per tick across replicas**: the second replica's step (d) sees A's fresh success.
- **Catch-up**: a worker down for 20 hours reads a 20-hour-old `last_success_at` when it starts and runs the job at once, not six hours later.
- **Missed runs are coalesced**: three missed ticks are *one* run, not three. That is correct here because the jobs are "delete everything older than X": the second and third run would find nothing. It would be wrong for a job such as "send the weekly digest for this week" and the record says so, because a junior will copy this pattern.
- **Overlap**: the in-process flag stops one process starting a slow run again at the next tick; the lock does the same across processes. Both are needed because the lock is released at commit and a flag is free.

**A failing job is not retried every minute.** After a failure the job is not due again for `min(interval, 5 minutes)`. Without that a permanently broken job would hit the database 60 times an hour per replica. The failure is in the row (`last_failure_at`, `last_error`) and it does not move `last_success_at`, so the metric goes stale and the alert fires: the failure is visible, not swallowed.

**Cost.** One cheap `SELECT` on a table of three rows per job per replica per minute. It is the price of not needing a clock to agree between processes.

**Rejected.** *Computing the next run from a cron expression*: more power than three jobs need. *Running every missed tick one after another*: wrong for these jobs and unbounded after a long outage.

## Decision 5: notification creation moves onto a BullMQ queue, but only when Redis is configured

**What.** With `REDIS_URL` set, approving or rejecting a question adds a job `{userId, type, questionId}` to a BullMQ queue `notifications` instead of inserting the row; the worker process consumes it and inserts. With `REDIS_URL` unset nothing changes: the row is inserted in the transaction, as today.

**Why not "always use the queue".** Redis is optional in this repo on purpose (a fresh checkout and every existing test need only Postgres). A feature that makes Redis mandatory would be a different product decision. The rate limiter already sets the precedent: use Redis when it is there, degrade to the in-process way when it is not. The same fallback covers **Redis down at the moment of the request**: if `queue.add` throws, insert the notification directly and log it. A review must never fail because the queue did.

**Enqueue after the transaction commits, never inside it.** If the job is added inside the transaction and the transaction then rolls back, a worker would deliver a notification for a decision that never happened. So the job is added *after* commit. **This gives up something real:** today the decision, its audit row and its notification commit together or not at all. With the queue there is a window (between the commit and the `add`) where a crash loses the notification. We accept it and say so, because a missed "your question was approved" is recoverable (the author sees the status on the question itself) and a phantom one is not. The design that closes the window is a **transactional outbox** (write the job to a Postgres table in the same transaction, and have the worker drain the table). It needs no Redis at all and is what we would build if the notification were something that must never be lost (a payment receipt). Rejected here because the ticket and the 201 module ask for a real broker with a dead-letter queue, and because the outbox is the *next* lesson, not this one.

**The idempotent consumer.** A queue gives *at-least-once* delivery: a worker can insert the row and crash before telling Redis, so the job runs again. Two defences: the job id is deterministic (`<questionId>-<decision time>`, so adding the same decision twice is one job; BullMQ refuses `:` in an id, so it is a dash), and the row's primary key is derived from that id (a UUID built from its hash), so a repeat is a unique-key violation the handler treats as "already done".

**Its own Redis connection.** BullMQ needs `maxRetriesPerRequest: null` (its workers block on a read) and must not share the rate limiter's client, whose 250 ms command timeout would break those reads. The queue gets connection options parsed from `REDIS_URL`; the rate-limit client is not touched.

**The dead-letter queue is a convention, not a feature.** BullMQ keeps failed jobs, but there is no "DLQ" switch. We do three things: the job has `attempts: 5` with exponential backoff; when the last attempt fails the worker copies the job into a second queue `notifications-dead` (with the error); and the API exposes the depth of that queue as a gauge so a non-empty dead queue can be alerted on. Nothing replays it automatically: a person looks, fixes the cause, re-adds. Replaying blindly is how a poison message loops for ever.

**Rejected.** *Postgres-only queue with `FOR UPDATE SKIP LOCKED`* (a perfectly good small queue, and the outbox above): kept as the upgrade path, not the choice, because the ticket asks for BullMQ and one useful thing to learn here is where a broker is *worse* than the database you already have. *SQS / Service Bus*: a cloud account for a learning repo. *`setImmediate` / an in-process queue*: dies with the process and is no queue.

## What each commit changes in the 201 rows

Rows move only as far as the evidence run in this task supports (the same rule T-43 followed: it kept 2.6 and 3.6 at *Partly* rather than overclaim). **2.9 Scheduled and recurring work** and **2.8 Background processing and messaging** both move from *Partly* / *Planned* to *Built*, with a written "Not built" list on each row: an alert never seen firing in a running Prometheus, a lease longer than five minutes, a transactional outbox, a dead-letter replay tool. Those are named limits of something that works, not missing halves of it; if a reader disagrees, the row text is where to argue.

## What changed from the plan

- **`interval_seconds` was dropped from `job_run`** while writing it (Decision 3 now says so): the interval is a constant in the code and the metric reads it from there. A copy in the table could disagree with the original.
- **The jobs run with the normal client, not inside the lock's transaction** (as Decision 1 said), so the `job_run` writes are separate statements while the lock is held. The failure row is therefore written even though the job failed.
- **`startMaintenance` no longer returns the timer; it returns `{ stop() }`.** `stop()` waits for runs in progress, which the worker's shutdown needs. The two older tests that called `clearInterval(timer)` (T-42 and T-43) were changed to `await timer.stop()`.
- **A `stopped` flag in the loop was deleted.** A mutation check showed it was redundant (`clearInterval` already stops new ticks); the survivor was a sign of dead code, not of a missing test.
- **The in-process "already running" set is not what stops a double start.** The mutation that removed it did *not* fail the overlap test, because the lock alone refuses the second start. It failed the "two workers" and "`stop()` waits" tests instead. What the set really buys: no database transaction per tick for a job that is already running, and a map that `stop()` can wait on. The lock is the correctness; the set is an economy. (Decision 4 called both necessary; the honest statement is "the lock is necessary, the set is cheap".)
- **Added, not planned:** a second alert rule (`NotificationDeadLetterNotEmpty`) with its own `promtool` test, because a dead-letter queue nobody is told about is a bin; an opt-in `redis` service in compose (`--profile queue`); a CI Redis service. The variable is `REDIS_TEST_URL`, the name the older Redis tests already use, not a new one.
- **Not tested, by construction:** "enqueue happens only after the transaction commits". The enqueue is a line after `await db.$transaction(...)` returns, so a rollback throws before it is reached. A test would need a way to make the transaction fail *after* the notification step, and there is none that does not also edit production code. Read the code, not a test, for this one.

## Results

Everything below was run on this machine (macOS, Docker Desktop, Postgres 17 and Redis 7), on the commits named. Scratch databases only (`qb_test`, `qb_migcheck_*`), a throwaway Redis on port 6390 and a throwaway compose project `qbt45`; the developer's `qb` stack was not touched by any test (see gotcha 8 for the one time a process pointed at it by mistake).

| What | Result |
|---|---|
| Full API suite on the final commit (`5afadf8`), with Redis | **68 files passed, 1 skipped; 1162 tests passed, 0 failed** (187 s) |
| New tests | `jobs.lock` 4, `jobs.deploy` 8, `jobs.run` 13, `jobs.schedule` 7, `jobs.queue` 13 (the last needs Redis; locally it skips without `REDIS_TEST_URL`, in CI it fails if the variable is missing) |
| Mutation checks (each applied, shown applied, restored) | Lock always granted → fails; timeout removed → fails; `isDue` always true → 3 fail; no second look under the lock → 1 fails; error not cut to 500 → 1 fails; failure moves `last_success_at` → 3 fail. Loop: overlap guard removed → 2 fail; no first tick → **survived** until a test with a ten-minute tick was added, then fails; `stop()` not waiting → 2 fail; tick interval changed → 1 fails. Queue: no fallback → 1; `P2002` not swallowed → 1; no `jobId` → 1; never to the dead queue → 1; dead queue on every failure → 3; no cooldown → 1; notifier ignored → 7 |
| Alert rules, `promtool test rules` (Prometheus v3.5.0) | Both rules pass. `2 *`→`20 *`, `>`→`<`, `for: 5m`→`0m`, dead-letter `> 0`→`> 5`, `for: 15m`→`0m`: each makes the test fail |
| `npm run migration-check` (base `dev`) | OK: `20261204100000_job_run` applied on top of a populated database; scratch database dropped |
| API image built | `dist/worker.js` and `dist/queue.js` present; `import('bullmq')` resolves in the runtime image |
| Throwaway compose project (`db`, `migrate`, `api`, `worker`, `redis`) | The worker logged `worker started` with `notificationQueue: true`; the API's `/api/metrics` showed `job_last_success_timestamp_seconds` for all three jobs (written by the worker container) and `notification_dead_letter_jobs 0`; `docker stop` of the worker exited **0** in under a second |
| `npm audit` | 21 vulnerabilities (15 moderate, 6 high) before and after adding BullMQ; no new ones, the critical gate passes |

**Not run:** the new CI steps (promtool, Redis service) on GitHub (no push yet; the first run will tell); an alert seen *firing* in a running Prometheus (none in this stack); Trivy on the changed image (not installed here; CI runs it); two workers racing on a *real* due job in compose (the two-process race is covered by tests with two clients, not by two containers); Redis restarting under a running worker.

## Gotchas (each cost time; each is now a test or a written rule)

1. **A session-level advisory lock and a connection pool do not mix.** `pg_advisory_lock` belongs to one connection; Prisma may send the unlock on another. Use `pg_try_advisory_xact_lock` inside a transaction: it ends with the transaction. (Decision 1; `jobs.lock.test.ts`.)
2. **A lock is mutual exclusion, not "once per tick".** Instance B arriving a second after A finished takes the free lock and runs the job again. The `job_run` row and a second look under the lock close that; a test uses a stale first read to prove the second look.
3. **BullMQ waits for ever for a Redis that is down.** `Queue.add` has no timeout of its own, so a review would hang with the queue. The producer uses its own connection (no offline queue, a command timeout), a one-second limit around `add`, and refuses to try again for five seconds after a failure. A worker needs the opposite settings (`maxRetriesPerRequest: null`), which is why the rate limiter's client cannot be reused.
4. **BullMQ forbids `:` in a job id.** The id is `<question id>-<decision time>`.
5. **The architecture guard flagged `result.question.updatedAt`** as code touching the question table (its regex looks for `.question.<x>`). The fix was to rename a variable, not to loosen the guard; a guard that can be argued with stops guarding.
6. **Editing a migration that was already applied somewhere.** I changed the new migration after `qb_test` had applied it; the NOT NULL column that was no longer in the schema failed every insert. For an unpublished migration the repair is to roll it back in the scratch database (`DROP TABLE`, delete its row from `_prisma_migrations`). Never do that to a migration that has been pushed.
7. **`prettier --write test` rewrote a generated file** (`policy.matrix.expected.ts`) that the policy test owns. Name the files you changed. It was reverted before the commit.
8. **A command pointed at the wrong database.** My first real boot of the worker used a `DATABASE_URL` whose `sed` did not change the database name, so two worker processes ran the housekeeping jobs once against the developer's running `qb` database. They log only when rows change and logged nothing, so nothing was changed, but it was luck that it was harmless. Every command now builds the URL with Node's `URL` and aborts unless the name is `qb_test`.
9. **A slow machine fails tests that are not wrong.** One full run took 3256 s (about 14 s of start-up per file) and failed 3 tests in 2 files; the run before and the three after took about 3 minutes and passed. It was not reproduced and is not explained beyond that; if it comes back, look at the machine first and the clock-based tests second (`jobs.schedule.test.ts` uses real time).
10. **`promtool`'s `time()` starts at 0.** A "never succeeded" gauge of 0 looks fine for the first 12 simulated hours and fires after; in production `time()` is about 1.8 billion, so it fires at once. The test evaluates at 13 h to model what production does at once.
11. **Tools differ by shell.** BSD `sed -i` needs an empty suffix argument; zsh does not split a variable into words, so `P="docker run ..."; $P ...` fails. Use a function.
12. **`npm run dev` no longer runs the jobs.** Anyone running the API alone must also run `npm run dev:worker -w @qb/api`, or tokens and idempotency keys are never purged. (docs/docker.md says so.)
13. **A new table must also go on the database diagram.** `apps/web/test/er.diagram.test.tsx` reads `schema.prisma` and fails when the How-it-works diagram lacks a table. I added `job_run` and ran only two web test files locally, so the first GitHub run of the web tests was red on it (the API tests, promtool and image jobs were green). Fixed in `ErDiagram.tsx`; the rule is: after a schema change, run the whole web suite too, not only the files you expect to be affected. The position of the new box on the page was not looked at in a browser.

## How to verify

```sh
# 1. The new tests (Postgres from .env; qb_test is created if missing). The queue tests need Redis:
docker run -d --name qb-t45-redis -p 127.0.0.1:6390:6379 redis:7-alpine
cd apps/api && REDIS_TEST_URL=redis://127.0.0.1:6390 npx vitest run test/jobs.lock.test.ts test/jobs.run.test.ts \
  test/jobs.schedule.test.ts test/jobs.queue.test.ts test/jobs.deploy.test.ts
# 2. The alert rules, with Prometheus's own tester:
docker run --rm -v "$PWD/deploy/alerts:/r" --entrypoint promtool prom/prometheus:v3.5.0 test rules /r/jobs.rules.test.yml
# 3. The whole stack, in a throwaway project that cannot touch yours (own ports, own volume):
API_HOST_PORT=14045 POSTGRES_HOST_PORT=15445 WEB_HOST_PORT=18045 REDIS_URL=redis://redis:6379 METRICS_TOKEN=<20+ characters> \
  docker compose -p qbt45 --profile queue up -d --build db migrate api worker redis
curl -s -H "Authorization: Bearer <that token>" localhost:14045/api/metrics | grep -E '^(job_|notification_)'
docker compose -p qbt45 --profile queue down -v
# 4. See a stale job: stop the worker, age the row, scrape again
#    UPDATE job_run SET last_success_at = now() - interval '13 hours';   -- then the gauge is 13 h old
```

## Check yourself

1. Why is the lock taken with `pg_try_advisory_xact_lock` inside a transaction and not `pg_advisory_lock`? What goes wrong with a pool? *(Decision 1, gotcha 1)*
2. Two workers start at the same second after a deploy. Name the two things that make the job run once, and which one would still be needed if the lock did not exist. *(Decisions 1 and 4; `runJob`)*
3. A worker is down for three days. What happens when it starts, and why is that right for the token purge and wrong for a weekly digest? *(Decision 4)*
4. The job throws every time. What does `job_run` show, what does `/api/metrics` show, when does the alert fire, and how often does the worker retry? *(Decisions 3 and 4)*
5. Why is the stale-job metric computed by the **API** and not reported by the worker? *(Decision 3)*
6. Why is the notification added to the queue **after** the review commits? What does that give up, and which design would give it back? *(Decision 5)*
7. The worker inserts the notification row and crashes before telling Redis. What happens next, and which two things make it harmless? *(Decision 5; `idFromJobId`, `P2002`)*
8. Redis is down when a reviewer clicks Approve. What does the reviewer see, what happens to the notification, and why does the *second* click not wait a second again? *(Decision 5; the cooldown; gotcha 3)*
9. A job fails its fifth attempt. Where does it go, who is told, and what must nobody do automatically? *(Decision 5; `NotificationDeadLetterNotEmpty`)*
10. Why does the rate limiter's Redis client use a 250 ms command timeout and BullMQ's worker none? What would each do with the other's setting? *(Decision 5; gotcha 3)*
