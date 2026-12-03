# T-39 · Correlation ID and tracing: link a browser action to a log line, and find a slow request from telemetry alone

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 modules practised:** 2.1 *Logging* (structured logs, correlation, redaction, volume) and 2.2 *Telemetry and tracing* (traces, spans, exporters, sampling).
**Branch:** `feat/T-39-correlation-and-tracing` (cut from `dev`). **One commit per Zoho subtask**, in this order: (1) a trace id from the browser, carried through the API and its logs → (2) quieter access logs and a bigger redaction test → (3) OpenTelemetry behind a flag → (4) custom spans for search and the duplicate check → (5) a KQL cheat-sheet and a reproducible exercise.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions were written *before* the code, **after a spike** (a throw-away experiment in a scratch folder outside the repo) that answered the two questions that could have changed the design. The sections after the decisions (results, findings, gotchas) were filled in as the work finished.

## The problem in plain words

A user says "the page broke at about two o'clock". Today the server makes up a request id for every request, writes it in the log and in an `X-Request-Id` header, and that is all. Three things are missing:

1. **The browser cannot say which request.** The id is born on the server, so the browser never knew it before the request, and the person looking at the screen has nothing to quote.
2. **Nothing connects the steps of one request.** A search takes 400 ms. Was it the Express handler, the database, or the duplicate check? There are metrics (counts and a histogram) but no *trace*: the story of one request, step by step.
3. **Nowhere to ask the question.** Even with a trace, you need a place to query it. In Azure that is Application Insights, queried with KQL.

## The spike: two unknowns that could have killed the plan

Before deciding anything, a scratch project (Express 5, `pg`, ESM, run as plain `node`, exporting to a fake ingestion server on this machine) answered:

| Question | Result |
|---|---|
| Does auto-instrumentation attach to an ESM + Express 5 + pg app run as plain `node`? | **Yes**, when the telemetry file is the *first import* of the entry file. No `--import` flag, so the Docker command and `npm start` stay as they are. |
| Is there exactly one copy of `@opentelemetry/api`? (Two copies means the "current span" is invisible across them and custom spans silently do nothing.) | **One.** `npm ls @opentelemetry/api` shows every line `deduped`. The lean alternative (separate SDK + Express instrumentation) has *conflicting peer ranges* (one wants api below 1.10, the other 1.10 or above), so it was rejected and the Azure distribution, which pins a consistent set, was used. |
| Does the id the browser sent end up as the backend's id? | **Yes.** The exported request has `operation id = the browser's trace id` and `parent = the browser's span id`; the `pg.query` spans are its children. |
| Is the search text or an email in the export? | **No** (checked by searching the whole captured body). The exporter drops the query string from the request URL. |
| Can a caller choose how much telemetry we keep? | The distro's default sampler keeps about **5 traces a second**: 60 requests sent in a burst, all claiming "sampled", produced **7** exported requests. (The spike also seemed to show that a request claiming "not sampled" was honoured and dropped. **That was wrong:** it came after the burst, when the rate limit was already used up. Run later at a high rate limit, the same request *was* exported. The sampler is a rate limit that ignores the caller's flag: a caller can neither inflate nor suppress what we keep.) |
| What does a failing exporter do? | Background export failures (connection refused, wrong protocol) leave the process **running** (20 s observed). But **awaiting the shutdown flush inside a signal handler crashed the process** with an unhandled `RestError`. The flush must be wrapped in try/catch with a timeout. |
| Dependency cost | The scratch tree: 602 lines of `npm ls --omit=dev --all`, 155 MB with Express and `pg`. |
| `npm audit` | **0 critical, 1 moderate advisory** (see "Decision 7"): the distro pins an HTTP instrumentation version whose *server* spans write the raw query string (`?q=<search text>`) into an attribute. The exporter did not forward it in the spike, but another exporter or processor would see it. |

## Decision 1: one id, and it is the W3C trace id

**What:** the browser makes a W3C `traceparent` header (`00-<32 hex trace id>-<16 hex span id>-<flags>`) for each request. **The trace id is the correlation id.** The API logs it as `traceId` on every line of that request, returns it in an `X-Trace-Id` header, and (when telemetry is on) the same value is the backend's `operation_Id`.

**Why one id and not two:** a made-up `X-Correlation-Id` next to the tracing system's own id gives you two ids to join, and the join is the part that breaks. With the W3C format the OpenTelemetry HTTP instrumentation reads the header itself, so the log and the span carry *the same* 32 hex characters without us writing any glue. With telemetry off, our own parser reads the same header and produces the same field.

**The server's request id does not change.** `X-Request-Id` stays server-made and authoritative, and the existing tests ("ignores a client-supplied id", "a NUL byte in it is ignored") stay **unmodified and green**. The client's value is a *different*, strictly validated field: lowercase hex, exactly 32 and 16 characters, neither all zeros, version `00` with no extra fields (a later version 01..fe may carry extra fields, which are dropped: the same rule as the OpenTelemetry propagator, see QA finding F1 below). Anything else is replaced by a fresh server-made id; it is **never echoed raw, never logged raw, and never causes a rejection**. A request must never fail because of a header that exists only to help us read logs.

**For the person:** the browser already *has* the trace id (it made it), so on a 5xx the error message ends with `(reference <trace id>)`. No id travels in a response **body**: bodies must stay byte-identical for "invisible" and "missing" (SEC-04).

**On a retry** (401, refresh, send again) the same trace id is reused with a new span id, so the failed call and the retry read as one story.

**Rejected:** a custom `X-Correlation-Id` (the join problem above); trusting the client's id as the request id (log forging, the reason the existing tests exist); putting the id in response bodies (breaks SEC-04); `crypto.randomUUID` in the browser (only available on secure origins, and this app is served over plain http in Docker, so `crypto.getRandomValues` it is).

## Decision 2: log hygiene is "successes only" and "never trust a header"

**What:** successful `/api/health*` and `/api/metrics` calls are not written to the access log (a probe every few seconds drowns real traffic). A **failing** health check is still logged (that is the line you want at 3 a.m.). The metrics middleware is separate and still counts every call.

**Why:** noise hides signal, but "suppress by path" alone also hides the 503. Suppress by *path and outcome*.

**Redaction, extended:** the telemetry connection string (it contains an instrumentation key) must not appear in any log line, including the startup line and a configuration error; and a hostile `traceparent` (huge, containing a NUL, CR/LF, ANSI escapes) must produce **one clean log line**.

## Decision 3: telemetry is off by default, and provably so

**What:** one flag, `TELEMETRY=off|azure` (default `off`), plus `APPLICATIONINSIGHTS_CONNECTION_STRING` when `azure`. The SDK is loaded with a dynamic `import()` **only** when the flag is on, so "off" means the packages are never even loaded, no outbound connection is ever made, and the unit tests never start the global SDK (it registers itself once per process and cannot be un-registered).

**Configured explicitly, not by default:** live metrics, standard metrics and performance counters off (we have our own Prometheus metrics and want no extra background traffic); `tracesPerSecond` configurable (default 5) because **sampling is the volume control**: the caller's "sampled" flag does not decide how much we keep, our own limit does.

**Shutdown:** the SDK is flushed inside `server.ts`'s existing 10-second hard stop, with a shorter timeout of its own, **inside a try/catch**, because the spike showed that an exporter error during shutdown crashes the process.

**Proof of the exporter:** the connection string's ingestion endpoint is pointed at a fake local HTTPS server and the captured request is decoded. **What is not proved:** that Azure accepts our payload. No Azure workspace was available; the format is the SDK's own.

**Rejected:** the lean set of separate OpenTelemetry packages (conflicting peer ranges, a second `@opentelemetry/api` copy); `--import` registration (changes the Docker `CMD`, `npm start` and compose for no benefit, the first-import file works); an Express instrumentation package (same conflict). The route is set on the span by our own small hook instead (`GET /api/questions/:id`, not just `GET`).

## Decision 4: custom spans carry counts, never text

**What:** `questions.search` and `questions.duplicate_check` spans, using only `@opentelemetry/api` (which is a no-op when the SDK is off). Attributes are booleans, counts and lengths: "has a keyword", "tag groups: 2", "limit: 20", "results: 14", "candidates: 3". **Never** the search text, the question text, an id of a restricted question or an email. Spans end in `finally`.

**Why:** telemetry is a second copy of your data, with a different audience and a different retention. A canary test sends a unique search term, an email and a password through the real export path and asserts none of them appears anywhere in the captured payload.

## Decision 5: the query string is scrubbed even though the exporter dropped it

The advisory (`GHSA-3v2p-hm54-8qcq`) says server spans carry the raw query string in `url.query`. Our exporter did not forward it, **but that is a property of one exporter**, so a span processor rewrites `url.query`, `url.full` and `http.url` before any exporter sees them. A mutation check removes it and a test must go red.

## Decision 6: KQL is derived, not remembered (subtask 5)

The cheat-sheet's table and column names come from the **captured envelopes** (`RequestData` becomes `requests`, `RemoteDependencyData` becomes `dependencies`, `operation.id` becomes `operation_Id`), not from memory. Every query is labelled **not run against a live workspace** unless it was. The exercise is reproducible: a scripted slow scenario, the captured telemetry file, and an answer key.

## What is *not* in this ticket (known limits)

- **Log sampling is deliberately not built.** Logs are one short line per request and a sampled log can drop exactly the line you need. Trace sampling (the volume that actually costs money) is built and configurable. Row 2.1 says so.
- **Azure acceptance is unverified** (above).
- **Metrics are not exported to Azure** (Prometheus stays the metrics story).
- **No browser-side telemetry** (the Application Insights web SDK); the browser only makes and sends the trace id.

## Results

| Subtask | Commit | What was built | Evidence |
|---|---|---|---|
| 1. One correlation id | `37f59bd` | the browser's W3C trace id on every call; the API logs it on every line and returns it in `X-Trace-Id`; a 5xx ends with `(reference <id>)` | 26 API + 6 web unit tests, 1 browser journey (every call's `traceparent` and the API's answer agree); the existing request-id tests untouched; **10 mutations caught**; nginx (the repo's own config) forwards the header, checked in a container |
| 2. Quiet probes, redaction | `9c968db` | a *successful* health or metrics call writes no access line; a failing one does; the metrics middleware still counts | 26 tests; **6 mutations caught** |
| 3. OpenTelemetry behind a flag | `69a3796` | `TELEMETRY=azure`, off by default; scrub, rate-limited sampling, safe shutdown | 16 in-process + 4 child-process tests (built JS under plain `node`, fake HTTPS ingestion); **13 mutations caught** (4 of them visible only in the child process: the flush crash, the off switch, the sampling rate and the import order); the production image builds and boots with the flag off and on, and exits 0 on SIGTERM |
| 4. Custom spans | `3b4bff7` | `questions.search`, `questions.duplicate_check`: counts and flags only | 9 tests; **7 mutations caught**; in the child-process test the pg statements are children of the search span |
| 5. KQL and exercise | `74318be` | `docs/observability.md`, `docs/telemetry-exercise.md`, real captured data, a generator | 8 tests check the answer key against the file; **3 corruptions of the data caught**; the offline (sqlite3) path was run end to end |

Dependency cost, measured against `dev`: production tree 444 to 886 lines, `node_modules` +147 MB, runtime image content size 274 MB to 306 MB (+32 MB), `npm audit` 19 to 21 findings (+2 moderate), still 0 critical.

**The id on the log line and the id in the backend are one value** (the point of Decision 1): the child-process test finds the request in the exported telemetry by the id the browser sent, and finds the log line by the same id. With no header the SDK makes the id and the log line carries *that* one.

## Gotchas (each cost time; each is now a test or a written rule)

1. **The spike's "a not-sampled caller is honoured" was wrong.** It was read off a request that came after the burst, when the rate limit was already spent. At a high limit the same request *was* exported. Lesson: a result that supports what you hoped is the one to re-run. The test now says what is true: the caller's flag neither inflates nor suppresses.
2. **The request logger wrote the raw `traceparent` header.** pino-http logs every request header, and this one is chosen by the caller (up to 8 KB of it). Found by the hostile-header test; the header is now redacted and only the validated `traceId` is logged.
3. **ES module order is not what it looks like.** A side-effect `import './telemetry'` as the first line of the entry file looks equivalent to "start telemetry, then load the app" and is not: a module that awaits does not make its siblings wait. `server.ts` starts telemetry and then `import()`s `main.ts`; importing it statically turns both Azure tests red (mutation 14).
4. **An unhandled error in the shutdown flush crashed the process** (found in the spike, reproduced by a committed test against a wrong-protocol endpoint, mutation caught). Telemetry must never be able to stop the service.
5. **`req.url` is rewritten while a router handles the request.** The probe check used it and silently stopped matching `/api/health` inside the app; `req.originalUrl` is the full path (mutation caught, and it is the evidence).
6. **My fake ingestion endpoint answered "0 received, 0 accepted" to every batch.** A real service says how many arrived. One request was missing from an early capture and did not return after the fake answered truthfully (evidence, not proof). The generator now refuses to write a file in which any request it sent is missing.
7. **My first exercise data had no rows in `department`.** Every list page took about 250 ms: with an empty table the planner expects one row and chooses a full scan plus a sort. The telemetry named the slow statement; `EXPLAIN` named the cause; the cause was in the test data. Five departments later the same query ran in 0.17 ms. (A brand-new deployment with a very large question table and no department yet would hit it too; not pursued.)
8. **A rate of 2 traces a second kept none of 60 requests that arrived within a second.** A limiter is a bucket, not a sample. The test uses 10 a second, sends the burst at once (a slow loop would let the bucket refill) and asserts "more than none, at most 25".
9. **zsh again:** `docker run $ENVV …` with an unquoted variable passes it as one word, so the container saw no environment and failed its configuration check. Quote each `-e` explicitly. (The same slip as in T-32.)
10. **`npm audit`: +2 moderate**, the advisory about the query string in server spans (Decision 5). The exporter did not forward it; a processor scrubs it regardless; CI gates on critical, which stays at 0. It clears when the distro pins a newer HTTP instrumentation.

## Known limits (stated, not fixed)

- **The access log still records the request URL with its query string** (a search term is in it), as it always has; `logging.test.ts` pins that on purpose. Telemetry is stricter because it leaves our boundary. Redacting the query in logs would be a separate decision: it removes useful debugging for search.
- **Azure acceptance is unverified.** The cheat-sheet's table mapping comes from captured envelopes; the query syntax is only read.
- When telemetry is on and an export fails, the SDK may buffer batches in a temporary folder on disk (its default offline storage). Not observed or measured here; check it before enabling in an environment with a strict data policy.
- **Log sampling is not built** (deliberately; see above).

## Check yourself (answer these with no notes)

1. Why is the correlation id the trace id of a `traceparent` header and not a custom `X-Correlation-Id`?
2. The server's `X-Request-Id` is ignored from clients, but a client-supplied `traceparent` is used. What makes the second safe, and what happens to a bad one?
3. A person quotes `(reference abc…)` from an error on screen. Where did that id come from, why is it not in the response body, and how do you find the request?
4. Why must a *successful* health probe not be logged, but a *failing* one must? Why could that not be done with pino-http's `ignore` option?
5. Why does `server.ts` import `main.ts` with `import()` instead of a normal import at the top?
6. A caller sends `traceparent: …-01` on 60 requests at once. How many traces do we keep, and who decides?
7. The spans carry `qb.search.keyword_length` but not the keyword. How does the type system enforce that, and what else would you check before sending a new attribute?
8. The exercise data first showed list pages taking 250 ms. What did the telemetry tell you, what did it *not* tell you, and what did?

## QA follow-up (the qa-agent's three Low findings, fixed)

- **F1, two parsers, two rules.** With telemetry on, the OpenTelemetry propagator reads the header; off, `trace.ts` did. The same `01-<id>-<span>-01-extra` header kept its id in one mode and was replaced in the other, and Decision 1 ("only version 00") was true only off. Fix: `trace.ts` now applies the propagator's rule (version 00 exact; 01..fe may add `-fields`, dropped; `ff` and upper-case refused), so a flag cannot change the answer. The parity test went from `it.fails` to a plain `it`. Lesson: when a library parses the same input as your code, copy its rule, not your idea of a stricter one.
- **F2, a loop that waits for luck.** `randomHex` redrew while the bytes were all zero; a random source stuck at zero froze the tab on every API call. Fix: no loop, set the last bit instead (an all-zero draw has a 2^-128 chance, so nothing is lost in practice).
- **F3, a silent, unthrottled probe.** Hiding the log line of a *successful* probe (subtask 2) left nothing to see when an anonymous caller flooded `/api/health/ready`. Fix: a per-IP limit on `/health*` and `/metrics` (`RATE_LIMIT_PROBE_PER_MIN`, default 600). A refused probe is a 429, and failures are always logged. It has its own setting because an existing test (`ratelimit.test.ts`, "leaves the health check and docs alone") says probes must not share the per-user limit.
