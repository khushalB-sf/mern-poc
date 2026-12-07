# Observability: from "it broke around two" to the exact statement

How a person's report becomes a log line, a trace and a number. Built in T-39 (`docs/201/T-39-correlation-and-tracing.md` has the why). Everything marked **(checked)** was run; the commands are named. What was **not** run is said plainly in each section and in the last one.

## 1. One id links everything

```
browser                      API                                   backend (optional)
───────                      ───                                   ──────────────────
makes a trace id        ──►  reads it (traceparent header)
sends  traceparent           puts it on EVERY log line (traceId)
                             answers with X-Trace-Id               operation_Id  = the same 32 characters
shows "(reference <id>)"     spans for http, pg, search, duplicates parent/child, under that id
on a server error
```

The id is the **trace id of a W3C `traceparent` header** (`00-<32 hex>-<16 hex>-01`). One value, not two to join: the log's `traceId` and the backend's `operation_Id` are the same characters (checked: `apps/api/test/telemetry.exporter.test.ts`, which runs the built API under plain `node` and compares the log line with the exported request).

It is **not** the request id. `X-Request-Id` is still made by the server and never taken from a client (a client-chosen id could forge log lines). The trace id is a second, strictly validated label: lowercase hex, version `00`, non-zero ids, exact length. Anything else is replaced by a fresh id; it is never echoed and never causes a rejection.

## 2. From a report to the evidence

A person tells you "it failed, reference `afea175bb1790343e23842bc0fbe4ceb`" (a server error ends with that reference; a client error does not, and is still known to the browser for a bug report).

**In the logs** (always available, no setup):

```sh
docker compose logs --no-log-prefix api | grep afea175bb1790343e23842bc0fbe4ceb
# or, structured:
docker compose logs --no-log-prefix api | jq -c 'select(.traceId == "afea175bb1790343e23842bc0fbe4ceb")'
```

Every line the request wrote carries `traceId`: the completed-request line, the audit line, an unhandled error. (A successful `/api/health*` or `/api/metrics` call writes no access line, by design; a failing one does.)

**In traces** (only when `TELEMETRY=azure`): section 4.

## 3. Turning tracing on

| Variable | Meaning |
|---|---|
| `TELEMETRY` | `off` (default) or `azure`. With `off` the OpenTelemetry packages are **never loaded** and nothing leaves the process (checked: a child-process test with an endpoint configured and the flag off sees zero connections). |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Required when `azure`. **A secret** (it holds the instrumentation key): never logged, never in an error (checked), keep it in `.env` or your secret store. |
| `TELEMETRY_TRACES_PER_SECOND` | Default 5. The volume limit (below). |

**What is sent:** one *request* per HTTP call (named by route pattern, `GET /api/questions/:id`, never the URL), *dependencies* (each `pg` statement, plus our two custom spans `questions.search` and `questions.duplicate_check`), and a few metric items the SDK sends itself (seen in the capture). Standard metrics, performance counters and live metrics are switched off: we have our own Prometheus metrics. **Not sent:** logs (they stay in the container's log), search text, question text, emails, passwords, ids of restricted questions.

**Sampling is a rate limit, and it is ours.** The SDK keeps at most `TELEMETRY_TRACES_PER_SECOND` traces a second. A caller cannot make us keep more by claiming "sampled" in its header: in the spike, 60 requests one after another, all with the flag set, exported **7** at the default rate of 5 a second; in the committed test, 60 at once at 10 a second export **at most 25** (asserted). The caller's flag does not suppress either: a request claiming "not sampled" was exported when under the limit (checked; an earlier note in this project claimed the opposite, from a test that had already used up the rate limit).

**Privacy rules for spans:** attributes are numbers and booleans only; this is enforced by the type (`withSpan` takes `number | boolean`, so a string is a compile error). The search span says "has keyword: true, keyword length: 12, results: 20, total: 20000", never the keyword. A canary test sends a unique search term, an email and a password through the real export path and asserts none appears anywhere in what was exported (checked). The HTTP instrumentation writes the raw query string (`?q=<search text>`) into a server-span attribute (advisory GHSA-3v2p-hm54-8qcq); our exporter did not forward it, but a processor scrubs it anyway so no exporter can. The access **log** keeps the request URL including its query, as it always has: the log stays inside your infrastructure, telemetry leaves it, so telemetry is the stricter of the two.

**It cannot take the service down.** A background export that fails (endpoint unreachable, wrong protocol) leaves the process running (checked, 20 s). The one place it was dangerous was the flush at shutdown: awaiting it threw an unhandled error that crashed the process. The flush is now wrapped, bounded (3 s) and logs only the error's name; a test reproduces the crash against a wrong-protocol endpoint and a mutation that removes the `catch` turns it red.

**Cost (measured):** production dependency tree 444 to 886 lines of `npm ls --omit=dev --all`; `node_modules` +147 MB; runtime image content size 274 MB to 306 MB (+32 MB); `npm audit` 19 to 21 findings (+2 moderate, the advisory above and its parent), still 0 critical, so CI's critical-level gate passes. One copy of `@opentelemetry/api` (`npm ls` shows every line deduped); a leaner set of packages was rejected because their peer ranges conflicted and would have created a second copy, which makes custom spans silently do nothing.

## 4. KQL cheat-sheet

> **Not run against a live workspace.** No Application Insights resource was available. The *table and column mapping* below is derived from the envelopes this API actually sent to a fake endpoint (`docs/telemetry/exercise-spans.csv` has them, one row each); the *query syntax* is standard KQL and is checked only by reading. The same questions are answered by real, run queries on that data in `docs/telemetry-exercise.md`.

### What an envelope becomes

| What the API sent (captured) | Application Insights table | Key columns |
|---|---|---|
| `RequestData` (one per HTTP call) | `requests` | `name` = `GET /api/questions/:id`, `duration` (ms), `success`, `resultCode`, `operation_Id` (**= the browser's trace id**), `operation_ParentId` (**= the browser's span id**), `id` |
| `RemoteDependencyData`, `type = postgresql` | `dependencies` | `name` = `pg.query:SELECT <db>`, `data` = the SQL text (placeholders, no values), `duration`, `target`, `operation_Id`, `operation_ParentId` |
| `RemoteDependencyData`, `type = InProc` (our custom spans) | `dependencies` | `name` = `questions.search` / `questions.duplicate_check`; our counts are in `customDimensions` (for example `qb.search.total`) |
| nothing (logs are not exported) | `traces` stays empty | join to the logs by `traceId` (section 2) |

Probes are in `requests` too (only the *log* line is suppressed): filter them out.

### Queries

```kusto
// 1. Which routes are slow? (probes excluded)
requests
| where timestamp > ago(1h) and name !startswith "GET /api/health"
| summarize n = count(), p50 = percentile(duration, 50), p95 = percentile(duration, 95), worst = max(duration) by name
| order by p95 desc
```

```kusto
// 2. What did a person quote? The reference IS the operation id: everything in that trace, in order
union requests, dependencies
| where operation_Id == "afea175bb1790343e23842bc0fbe4ceb"
| project timestamp, itemType, name, duration, data, id, operation_ParentId
| order by timestamp asc
```

```kusto
// 3. Same route, split by what the search span recorded (the custom attributes)
requests
| where name == "GET /api/questions"
| join kind=inner (
    dependencies
    | where name == "questions.search"
    | project operation_Id,
              hasKeyword = tostring(customDimensions["qb.search.has_keyword"]),
              total      = tolong(customDimensions["qb.search.total"])
  ) on operation_Id
| summarize n = count(), avg_ms = avg(duration), max_ms = max(duration) by hasKeyword, total
| order by avg_ms desc
```

```kusto
// 4. Which database statement is the long one, in the slowest requests?
let slow = requests | where name == "GET /api/questions" | top 20 by duration desc | project operation_Id, requestMs = duration;
dependencies
| where type == "postgresql" and name startswith "pg.query"
| join kind=inner slow on operation_Id
| summarize longest = max(duration) by operation_Id, requestMs
| extend share = round(100.0 * longest / requestMs, 0)
| order by requestMs desc
```

```kusto
// 5. Errors: failed requests and what ran in them
requests | where success == false | project timestamp, name, resultCode, operation_Id | order by timestamp desc
```

```kusto
// 6. How many traces did sampling keep? (compare with your request counter in /api/metrics)
requests | summarize kept = count() by bin(timestamp, 1m)
```

## 5. Background jobs: did it run, and did it stop? (T-45)

Three jobs clean up what only grows: expired refresh tokens, expired idempotency keys, users deleted more than 30 days ago. They run in the `worker` service (`apps/api/src/worker.ts`), not in the API. Each attempt leaves a row in `job_run`:

```sh
docker compose exec db psql -U "$POSTGRES_USER" "$POSTGRES_DB" -c \
  "SELECT name, last_success_at, last_failure_at, last_error, last_duration_ms, last_changed FROM job_run"
```

The **API** (not the worker: a dead worker cannot report itself) turns the table into two gauges on `/api/metrics`:

| Metric | Meaning |
|---|---|
| `job_last_success_timestamp_seconds{job}` | Unix time of the last success; **0** if the job has never succeeded (so "the worker never started" is stale, not absent) |
| `job_interval_seconds{job}` | How often it should succeed (from `JOBS` in `maintenance.ts`) |

The alert is in `deploy/alerts/jobs.rules.yml`: `time() - job_last_success_timestamp_seconds > 2 * job_interval_seconds` for 5 minutes (one missed run is allowed). **(checked)** with `promtool test rules deploy/alerts/jobs.rules.test.yml` (Prometheus v3.5.0, in Docker): a healthy job, a job that missed one run, a job stopped for 13 h, and a job that never succeeded; also that it is only *pending* before the 5 minutes pass. Changing `2 *` to `20 *`, `>` to `<`, or `for: 5m` to `0m` each makes that test fail. This repository's compose stack has no Prometheus, so nothing here has been seen *firing* in a running one; the rule is tested, not deployed.

**The notification queue** (only with `REDIS_URL`; docs/docker.md) adds two gauges: `notification_queue_waiting_jobs` (waiting, or delayed for a retry) and `notification_dead_letter_jobs` (failed every attempt, waiting for a person). `NotificationDeadLetterNotEmpty` fires when the second is above 0 for 15 minutes; it is in the same rules file and tested the same way (changing `> 0` to `> 5`, or `for: 15m` to `0m`, makes the test fail). Nothing empties the dead-letter queue by itself: a person reads the jobs (each carries the error and the ids), fixes the cause and adds them again.

A job that throws does not stop the others and does not throw into the timer: the error is written to `last_error` (cut to 500 characters) and the log, and `last_success_at` is left alone, so the alert fires.

## 6. What is not proved

- **Azure accepting the payload.** The format is the SDK's own and was captured intact; no workspace was available to confirm ingestion, or that the cheat-sheet queries return what is described. Treat section 4 as correct-by-construction, not as tested, until someone runs it once and notes the date here.
- **Log sampling is deliberately not built.** One short line per request; sampling logs can drop exactly the line you need. Trace sampling (the volume that costs money) is built and configurable.
- **No browser-side telemetry.** The browser makes and sends the trace id; it does not report timings.
- **Metrics are not exported.** Prometheus (`/api/metrics`) remains the metrics story.
