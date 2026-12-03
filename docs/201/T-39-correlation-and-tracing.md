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
| Can a caller choose how much telemetry we keep? | The distro's default sampler keeps about **5 traces a second**: 60 requests sent in a burst, all claiming "sampled", produced **7** exported requests. A request claiming "not sampled" produced none. |
| What does a failing exporter do? | Background export failures (connection refused, wrong protocol) leave the process **running** (20 s observed). But **awaiting the shutdown flush inside a signal handler crashed the process** with an unhandled `RestError`. The flush must be wrapped in try/catch with a timeout. |
| Dependency cost | The scratch tree: 602 lines of `npm ls --omit=dev --all`, 155 MB with Express and `pg`. |
| `npm audit` | **0 critical, 1 moderate advisory** (see "Decision 7"): the distro pins an HTTP instrumentation version whose *server* spans write the raw query string (`?q=<search text>`) into an attribute. The exporter did not forward it in the spike, but another exporter or processor would see it. |

## Decision 1: one id, and it is the W3C trace id

**What:** the browser makes a W3C `traceparent` header (`00-<32 hex trace id>-<16 hex span id>-<flags>`) for each request. **The trace id is the correlation id.** The API logs it as `traceId` on every line of that request, returns it in an `X-Trace-Id` header, and (when telemetry is on) the same value is the backend's `operation_Id`.

**Why one id and not two:** a made-up `X-Correlation-Id` next to the tracing system's own id gives you two ids to join, and the join is the part that breaks. With the W3C format the OpenTelemetry HTTP instrumentation reads the header itself, so the log and the span carry *the same* 32 hex characters without us writing any glue. With telemetry off, our own parser reads the same header and produces the same field.

**The server's request id does not change.** `X-Request-Id` stays server-made and authoritative, and the existing tests ("ignores a client-supplied id", "a NUL byte in it is ignored") stay **unmodified and green**. The client's value is a *different*, strictly validated field: lowercase hex, exactly 32 and 16 characters, version `00`, neither all zeros. Anything else is replaced by a fresh server-made id; it is **never echoed raw, never logged raw, and never causes a rejection**. A request must never fail because of a header that exists only to help us read logs.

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

## Results, findings and gotchas

*(filled in as the work finished: see the sections below)*
