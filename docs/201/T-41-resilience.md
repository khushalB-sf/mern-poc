# T-41 · Resilience: every network call fails eventually, so every network call gets a bound, a plan and a test

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 module practised:** 2.4 *Resilience* (timeouts, retries with backoff and jitter, circuit breakers, graceful shutdown, failure drills).
**Branch:** `feat/T-41-resilience` (cut from `dev`). **One commit per Zoho subtask**, in this order: (1) audit the timeouts at every level and fix the ones that have none → (2) web retry with backoff and jitter, GET only → (3) Redis down must add no per-request latency (circuit breaker) → (4) SIGTERM lets in-flight requests finish, and a failure drill that kills the database and then Redis.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions were written *before* the code, after a spike (`apps/api/scripts/resilience-spike.ts`, committed, rerunnable) that measured what every edge does **today**. The sections after the decisions (results, gotchas) were filled in as the work finished.

## The problem in plain words

A request in this system crosses five edges. Every one of them is a place where the other side can be slow, silent or gone:

```
browser ──► nginx ──► API (Node) ──► Postgres
                          └──────► Redis (rate-limit counters, optional)
                          └──────► Azure Monitor (telemetry, optional, T-39)
```

"Resilience" is not "nothing ever fails". It is three promises, one per kind of failure:

1. **Slow or silent peer → a bound.** Nothing waits forever. Every wait has a number on it, and the numbers *nest*: the inner, more specific wait must give up first, so the error you see names the real cause.
2. **Brief failure → a retry, only where a retry is safe.** A read can be repeated; a write that may have succeeded cannot (that is T-42, idempotency keys).
3. **Longer failure → degrade, do not stall.** If a helper (Redis) is down, requests must not each pay for finding that out.

The ticket description says "the statement timeout and graceful shutdown already exist; audit and complete the rest". So the first job is an honest audit, edge by edge, with measured numbers. The second is to fix what the audit finds.

## The spike: what every edge does today (measured, Node 22.19, this laptop)

`npm run resilience-spike -w @qb/api`. A *black hole* is a TCP server that accepts a connection and never answers (a hung or half-firewalled peer). *Refused* is a closed port. *Reset* accepts and immediately destroys the socket.

| Edge | Situation | What happened | Verdict |
|---|---|---|---|
| Node `http.Server` | defaults | `requestTimeout` 300 000 ms, `headersTimeout` 60 000, `keepAliveTimeout` 5 000, `timeout` 0 | **defaults only**, never chosen: 5 minutes to deliver one request |
| API → Postgres | peer is a black hole, no connect bound | still waiting after 7 000 ms (it never gives up) | **no bound** |
| API → Postgres | connection refused / reset | fails in 5 to 30 ms | fine, fast |
| API → Postgres | `connectionTimeoutMillis: 1500` | gave up at 1 505 ms | the fix works |
| API → Postgres | pool full (3 busy for 3 s), 4th query | waited 2 529 ms, then ran | **no bound** on waiting for a free connection |
| API → Postgres | pool full, `connectionTimeoutMillis: 1000` | `timeout exceeded when trying to connect` at 1 004 ms | bounded |
| API → Postgres | a 6 s statement inside `$transaction` (Prisma's default transaction timeout is 5 000 ms) | the statement ran the full 6 s, then `P2028` at commit (`timeTaken 6025`) | the 5 s transaction timeout **does not cancel a running statement**; only the 15 s `statement_timeout` does |
| API → Redis | down, 1 limiter, refused / black hole / reset | **every** request pays about 1 000 ms (sequence `626 1006 404 1010 1006 1006`) | **a real per-request cost** |
| API → Redis | down, 2 stacked limiters (the login route has two) | about 2 000 ms per request | stacking adds up |
| nginx | `proxy_read_timeout 30s` only | connect and send fall back to nginx's defaults (60 s each; from the nginx documentation, **not run here**: no nginx binary, and Docker does not answer on this machine) | defaults, unbounded for our purposes |
| Browser → nginx | `fetch` with only the caller's cancel signal | no deadline at all (a hung request is a spinner forever) | **no bound** |
| API → anything else | `grep fetch(\|http.request` in `apps/api/src` | nothing except Redis and the Azure SDK (bounded in T-39: 3 s shutdown flush, an exporter failure never reaches a request) | the table is complete |

Two surprises worth keeping:

- **Prisma queries are lazy.** `db.$queryRaw\`…\`` returns a promise-like that does not *start* until someone awaits it. My first pool-full experiment "held 10 connections" by creating ten of them and awaiting none, so the 11th query found an empty pool and the experiment said "no problem". The fix is `Array.from({length: n}, async () => db.$queryRaw\`…\`)` (an `async` wrapper starts it). Lesson: a test that proves nothing happened must first prove that something *could* have.
- **The Redis cost is per request, not per outage.** The comment in `redisStore.ts` said an outage "costs a request at most a second before it fails open". True for one request; but *every* request pays it, for as long as Redis is down. That is the answer to subtask 3's question ("does Redis-down add per-request latency?"): **yes**, so the circuit breaker is built, not skipped.

A related finding already sat in the repo: the T-39 QA pass wrote an `it.fails` test (`trace.pass2.test.ts`, "F3 liveness and the shared store") showing `/api/health/live` waiting on the rate-limit store. This ticket turns that red-by-design test into a plain passing one.

## Decision 1: the timeout budget (nested, inner shorter than outer)

**What.** One table of every wait, shortest first. The rule: *the wait closest to the problem gives up first*, so a slow database yields "the database was too slow" and not "nginx gave up".

| # | Wait | Value | Set where | Why this number |
|---|---|---|---|---|
| 1 | Redis command | 250 ms (was 1 000) | `redisStore.ts` | a rate-limit increment is one round trip, typically under 5 ms; 250 ms already means "unhealthy" |
| 2 | Redis connect | 1 000 ms (ioredis default is 10 000) | `redisStore.ts` | same reason |
| 3 | Postgres connect / wait for a pooled connection | 2 000 ms (`DB_CONNECT_TIMEOUT_MS`, was unbounded) | `db/prisma.ts` | a healthy connect is milliseconds; if a request waited 2 s for a connection the pool is the problem |
| 4 | Postgres statement | 15 000 ms (`DB_STATEMENT_TIMEOUT_MS`, already there) | unchanged | the longest legitimate query is the keyword search; it is measured in tens of ms |
| 5 | Node: headers received | 10 000 ms (`headersTimeout`) | `server.ts` via `src/limits.ts` | a browser sends headers at once; nginx already buffered them |
| 6 | Node: whole request received | 30 000 ms (`requestTimeout`) | same | bodies are capped at 200 kB by nginx |
| 7 | nginx → API connect | 5 000 ms (`proxy_connect_timeout`, default 60 s) | `nginx.conf` | the API is on the same network |
| 8 | nginx waits for the API's answer | 30 000 ms (`proxy_read_timeout`, already there) | unchanged | > statement timeout, so a slow query is reported by the API (503), not by nginx |
| 9 | Browser waits for everything | 35 000 ms (`AbortSignal.timeout`) | `client.ts` | > nginx, so the proxy's answer arrives before the browser gives up |

**Why nested.** If the browser gave up at 10 s while the database allowed 15 s, the user would see a generic "timed out" while the server kept working on a result nobody will read. With the inner wait shortest, each layer can report something true.

**How the caller sees it.** A pool wait, connect failure or statement timeout used to become a generic `500 INTERNAL`, which tells the client "a bug" and gives it no reason to retry. They now map to **`503` + `Retry-After`** with the same uniform body shape. 503 is the one status that says "the server is fine, the *situation* is temporary". It is also what makes Decision 2's retry safe to define.

**Rejected.**
- *A per-route deadline middleware in Express.* It cannot cancel the database work already running, and it would duplicate the statement timeout and nginx's read timeout. Three bounds (3, 4, 8) already surround a request.
- *Raising Prisma's transaction timeout to match.* The spike shows the transaction timeout does not stop a statement mid-flight anyway; it only fails the commit afterwards. The real bound is the statement timeout; the record says so instead of pretending the 5 s number protects anything.
- *`keepAliveTimeout`.* nginx talks to the API over HTTP/1.0 with no upstream keep-alive, so the classic race (the API closes an idle connection at the moment the proxy reuses it) cannot happen today. The value is set explicitly (5 s, unchanged) with a comment to revisit when a load balancer with upstream keep-alive arrives (T-47). Setting it differently now would be fixing a problem we do not have.

## Decision 2: retries live in one place, are GET-only, and carry jitter

**What.** The web already retries: React Query is configured with `retry: not a 4xx and fewer than 2 tries`, and its default delay is `1000·2ⁿ` ms with no randomness. So the work is not "add a retry layer" (that would multiply: 3 × 3 = 9 attempts for one click) but **"make the existing one correct"**:

- Retry only what is *transient*: a network failure (`fetch` throws `TypeError`), `502`, `503`, `504`. **Not `500`** (a bug repeats itself; retrying hides it) and **not a timeout** (a request that hung for 35 s will not be better in 35 s; the person gets the error and a button).
- **Full jitter**: the delay is a random number between 0 and `min(cap, base·2ⁿ)`. Without randomness, a thousand browsers that all failed together all come back together and flatten the server again (a *retry storm*). With base 500 ms and cap 4 s, a request retries after at most 0.5 s, then at most 1 s.
- Honour **`Retry-After`** from the server when it is smaller than the cap.
- **Mutations are never retried** (`mutations.retry: false`, stated explicitly so a later change to the library default cannot switch it on). A timed-out POST may have succeeded; repeating it is only safe with an idempotency key (T-42).

**Rejected.**
- *Retrying inside `apiFetch`.* Two layers retrying = multiplicative attempts. One layer, the one that already exists and already knows about cancellation.
- *Retrying 429.* The server is telling you to slow down; a retry in half a second is the opposite.

**Known cost of retries (write it down, it is the point of the exercise):** retries multiply load exactly when the server is weakest. The caps (2 retries), the jitter and the 503 `Retry-After` are what keep that multiplication bounded; the circuit breaker below is the server-side version of the same idea.

## Decision 3: Redis down must cost nothing, and "nothing" must not mean "no protection"

**What.** A small circuit breaker around the rate-limit store, with an **in-memory fallback**.

```
closed ──3 failures in a row──► open ──5 s later──► half-open ──1 trial succeeds──► closed
   ▲                              │ (every call skips Redis,        │ the trial fails
   └──────────────────────────────┘  uses memory, costs ~0 ms)      └────────► open again
```

- **closed**: use Redis. A failure (error or the 250 ms command timeout) counts; a success resets the count.
- **open**: do not touch Redis at all. Counters live in this process's memory.
- **half-open**: after the cooldown exactly **one** call tries Redis; everyone else keeps using memory. Success closes the breaker, failure re-opens it.

**Why a fallback and not just "fail open".** Failing open (let everyone through) is what the code did, and for an overall request limit it is acceptable. But the *login* limiter ("5 wrong passwords per account per window") exists to stop password guessing. Failing open during a Redis outage would turn the outage into a free brute-force window. In-memory counters keep the protection **per process**: with N API instances an attacker gets up to N times the allowance, never unlimited. That trade is stated, not hidden.

**Probes never use Redis.** `/api/health*` and `/api/metrics` are rate-limited per IP to refuse an anonymous flood (T-39 follow-up F3). That limiter now always uses memory, so liveness and readiness cannot be slowed (or taken down) by a Redis problem. A probe that depends on a helper is a probe that lies about the service.

**Rejected.**
- *`enableOfflineQueue: false`* (make commands fail at once while disconnected). It helps the "refused" case but not the black hole (connected, never answers), and it would make the very first calls at boot fail while the connection is still being made.
- *A library (opossum, cockatiel).* A new dependency for ~60 lines of state machine we need to understand anyway, and the T-39 cost table is a reminder that dependencies are not free.
- *Per-limiter breakers.* One Redis, one breaker: if it is down for one limiter it is down for all of them, and a shared breaker means the second stacked limiter costs nothing.

## Decision 4: prove SIGTERM and the two failures with a drill, not by reading code

**What.** `server.ts` already handles SIGTERM (stop accepting, drain, close pool, exit). Nothing tested it. Two tests run the **built API as a real child process** (the same harness T-39 used):

1. **SIGTERM mid-request.** A test holds a row lock, sends a request that must wait for that lock, sends SIGTERM while it waits, releases the lock, and asserts: the request **completes with 200**, new connections are **refused**, and the process **exits 0**.
2. **Failure drill.** The API runs against a Postgres reached through a small TCP proxy and a Redis that is a fake speaking just enough of the protocol. Kill the proxy: `/health/live` still 200, `/health/ready` 503, a data request fails **fast with 503** (not after 30 s), and the API **recovers without a restart** when the proxy returns. Then kill the fake Redis: requests stay fast once the breaker opens; when it returns, the breaker closes.

**Honest limit.** There is no real Redis server on this machine (and Docker did not answer), so recovery is proved against a *fake* that implements `SCRIPT LOAD` and `EVALSHA` exactly as `rate-limit-redis` calls them. The test file says so at the top. It proves our breaker and our wiring; it does not prove Redis's own behaviour.

## What is *not* in this ticket

- **Idempotency keys / safe retries of writes**: T-42.
- **Alert rules** ("breaker open for 5 minutes") and runbooks: T-40. The breaker logs each state change, which is what an alert would read.
- **Deployment-time behaviour** (preStop hooks, rolling updates, readiness gates): T-46 / T-47.
- **A bulkhead** (separate pools per feature) and **hedged requests**: real techniques, no evidence they are needed here.
