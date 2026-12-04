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

Rows move only as far as the evidence run in this task supports (the same rule T-43 followed: it kept 2.6 and 3.6 at *Partly* rather than overclaim).

## What changed from the plan

*(filled in as the work finishes)*

## Results

*(filled in as the work finishes)*

## Gotchas

*(filled in as the work finishes)*

## How to verify

*(filled in as the work finishes)*

## Check yourself

*(filled in as the work finishes)*
