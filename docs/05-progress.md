# Progress log

| Task | Status | Evidence |
|---|---|---|
| T-01 repo, workspaces, TS strict, ESLint, Prettier | Done | `npm run lint`, `npm run typecheck`, `prettier --check` all pass |
| T-02 compose `db` | Done | `docker compose up -d db` → healthy; Postgres 17.11; host port **5436** (5432-5435 are used by other local containers) |
| T-03 Prisma spike | Done | Generated columns drift; expression indexes do not. See ADR-003 |
| T-04 schema + migration | Done | 9 tables, `prisma migrate diff` empty, CHECK/FK/unique verified by hand in psql (rolled back); **automated schema test still to write in T-08** |
| T-06 API foundation | Done | 16 vitest tests pass: env validation (no secret echo, dev-only placeholder guard), uniform error shape, no stack/DB-detail leaks, own X-Request-Id, helmet headers, cookie/authorization never logged, `/api/health` 200/503. `npm run lint` + `typecheck` clean |
| T-05 API Dockerfile + compose `api` | Done (web service added in T-19) | Image builds; `api` healthy; migrations auto-apply; a throwaway second Compose project started from an empty DB, migrated, seeded and went healthy, then was removed with only its own volume. Commands in `docs/docker.md` |
| T-07 Seed | Done | 11 users, 6 departments, **1,507 questions** by default (1,500 generated + 4 fixtures + 3 review demos), ~1 s; runs on start when `SEED_ON_START=true` and the DB is empty; refuses to reseed a non-empty DB. *(This row used to say 5,004; that was an earlier, larger seed vocabulary. Today the seed's unique-text rule caps it near 1,840 even if asked for more; `docs/201/T-28-close-the-gaps.md` explains.)* |
| T-08 Test harness | Done | `qb_test` auto-created and migrated by vitest globalSetup; per-file truncate refuses non-`_test` DBs; files run serially; fixture world with 8 users in every role/grant combination |
| T-09 Auth | Done | 44 tests (see below) |
| T-10 Refresh rotation + CSRF origin check | Done | rotation, family revoke on replay, atomic single-use (concurrent refresh: exactly one wins), logout, Origin allow-list |
| T-11 Validation + tag parser | Done | Zod strictObject query schema; unknown category/value/param, bad uuid, limits all 400 |
| T-12 Visibility search | Done | `question.repo.ts` is the only reader; visibility, filters, FTS and paging in SQL. SEC-04 parameterised over 7 query shapes x 4 unpermitted users, each compared (status, headers, body) with a genuine no-match control, plus permitted-user positive controls |
| T-13 get-by-id, tags, clients | Done | invisible == nonexistent 404 (identical status, headers, body); `/clients` lists only own grants; `/tags` global, no counts |
| T-14 Create question | Done | POST with tags, client grant check (ungranted == nonexistent), atomic with audit (trigger-forced failure rolls everything back) |
| T-15 Duplicate detection | Done | trigram >= 0.6 over *visible* rows; 409 with matches + `DUPLICATE_REJECTED` audit; `confirmNotDuplicate` override recorded; restricted near-duplicates neither flagged nor leaked |
| T-16 Edit + history | Done | AUTH-03 matrix (12 role/ownership/visibility cells, direct by ID); invisible -> 404 before 403; `clientId` immutable; history hides duplicate-override payloads |
| T-17 Hardening | Mostly done | architecture-guard test (+ proof the guard bites), route sweep (12/12 routes), per-user rate limit with no RateLimit headers (they would break SEC-04 indistinguishability), unsafe raw SQL banned. helmet/CSP, log redaction, login limit done earlier |
| T-18 Audit assertions | Done | row + structured log for created / updated / rejected duplicate / overridden, with actor and time |
| T-20 Perf | Done (T-28) | Measured at 5,000 and 10,000 rows with the repeatable `npm run perf -w @qb/api` (scratch databases, EXPLAIN plus p50/p95). Everything is single-digit to low-tens of ms except **deep offset paging** (offset 9,980: 11 ms p50 vs 3.6 ms page 1), which is the reason for T-30. Caveats (cloned data, not a load test): `docs/perf.md` |
| API docs (Swagger UI) | Done | `/api/docs` + `/api/openapi.json` (OpenAPI 3.1). Request bodies generated from the Zod schemas; a test fails if any route is missing from the spec or the spec lists a route that does not exist. Page renders under the strict CSP (checked with headless Chrome). **Not verified in a browser:** the Try-it-out login-then-call cookie flow (server side covered by a same-origin test) |
| T-19 Web scaffold + nginx + `web` service | Done | Vite 8 / React 19 / Router 8 / TanStack Query 5 / RHF + Zod / Tailwind 4. nginx serves the build and proxies `/api` (single origin), unprivileged, strict CSP. Stack healthy; login, cookies, CSRF Origin check, search verified through `:3000` |
| T-21 List UI | Done | URL-synced filters and keyword (shareable, Back-safe), debounced search, removable filter chips, skeleton / empty / error / refreshing states, pagination, mobile filter sheet, restricted-question marking |
| T-22 Form / detail UI | Done | add + edit form (RHF + Zod, counters, inline and server field errors, focus to first error), duplicate dialog with side-by-side comparison and similarity bar, detail with history, role-aware controls, neutral not-found |
| T-23 Accessibility | Done | axe-core in unit tests (9 screen states) and in **real Chrome on the production build, light and dark, 8 screens each, incl. colour contrast: 0 violations**. Native dialog / fieldset / checkbox semantics, skip link, focus management, reduced motion respected. `eslint-plugin-jsx-a11y` could not be used (it does not support ESLint 10) |
| T-24 CI | Done, green on GitHub | `.github/workflows/ci.yml`. First GitHub run (push to `main`) was red at one step only, "Dependency audit (critical)" (`cross-spawn`). Fixed by T-28 with a lockfile bump; the T-28 and T-30 pull requests then ran green (checks and e2e) on 2026-12-02 |
| T-25 Playwright | Done | `apps/web/e2e/journeys.spec.ts`: 11 journeys in real Chromium on their own database, all passing on 2026-12-01 |
| T-26 README / walkthrough | Done | `README.md`, `docs/docker.md`, `docs/07-poc-walkthrough.md` (every feature, mapped to the 101 path) and `docs/06-security-review.md` all exist. *(This row used to say the walkthrough and security review were not written.)* |
| T-27 final verification | Done (T-28) | `docs/verification.md`: every requirement marked verified / superseded / not built / not verified, each citing something run on 2026-12-01, plus a clean-clone `docker compose up` in an isolated project (healthy, migrated, 1,507 questions, login works) |

## 201 track (React to Full Stack 201)

One branch per task, cut from `dev`. Each task has its own teaching record in `docs/201/`: what changed, why, how, the alternatives we rejected, and questions to check understanding.

| Task | Status | Record |
|---|---|---|
| T-28 Close the gaps the repo already admits | Done, merged to `dev` | `docs/201/T-28-close-the-gaps.md` |
| T-29 Put the 201 path inside the product | Done, merged to `dev` | `docs/201/T-29-201-path-in-product.md` |
| T-30 Cursor pagination for the question list | Done, merged to `dev` | `docs/201/T-30-cursor-pagination.md` |
| T-32 Expand-and-contract: client → department API rename | Done, merged to `dev` (PR #5) | `docs/201/T-32-expand-and-contract.md`, `docs/runbook-migrations.md` |
| T-33 Concurrency matrix (races, partial failure, deadlock, two tabs) | Done, merged to `dev` (PR #6) | `docs/201/T-33-concurrency-matrix.md`, `docs/concurrency.md`, `docs/two-tabs-spec.md` |
| T-34 Authorization as one policy (policy module, route access classes and wrong-department sweep, read-only API keys, RLS spike) | Done, merged to `dev` (PR #7) | `docs/201/T-34-authorization-policy.md`, `docs/permissions.md`, `docs/spikes/rls.md` |
| T-39 Correlation id and tracing (trace id from the browser on every log line, quiet probes, OpenTelemetry behind a flag, custom spans, KQL and an exercise) | Done (PR #8 into `dev`) | `docs/201/T-39-correlation-and-tracing.md`, `docs/observability.md`, `docs/telemetry-exercise.md` |
| T-41 Resilience (a bound on every wait, 503 for a busy database, jittered read retries, Redis circuit breaker with in-memory fallback, SIGTERM and failure drills) | Done (PR #9 into `dev`) | `docs/201/T-41-resilience.md` |
| T-42 Idempotency keys (`Idempotency-Key` on create and review, replay, 422 on reuse, web retries of keyed writes, expiry and purge) | Built on branch `feat/T-42-idempotency-keys`; not pushed, no PR yet | `docs/201/T-42-idempotency-keys.md` |

**Test status:** run `npm test -w @qb/api` and `npm test -w @qb/web` (both green; `npm run test:cov -w @qb/api` for coverage). Counts are deliberately not written here any more: they went stale within a week. The red-team results and coverage figures are in `06-security-review.md`.
**Mutation checks (each restored afterwards):** dropping the visibility predicate from search fails 11 tests and from get-by-id fails the IMP-02 test; dropping the edit-permission check fails 5; making the duplicate search see restricted rows fails 2; returning 403 instead of 404 for invisible edits fails 5.

## Known issues
- **Host disk space.** A full disk blocked Docker earlier (see T-05, `docs/docker.md`); Docker works now, but the host was at ~80% with ~3 GB free on 2026-10-16.
- `npm audit --omit=dev` reports **6 high and 0 critical** findings (the critical `cross-spawn` one was fixed in T-28): the `prisma` CLI's transitive `deepmerge-ts`, `effect` and `mysql2` (build-time only; the MySQL driver is unused) and `react-router` 8.0.0-8.5.0 (server-side-rendering advisories; this is a client-only app). They are below the CI gate (critical only). A patch bump of `prisma` (7.10.1) and `react-router` (8.5.3) is outside our exact pins and should be its own dependency-upgrade task.
- Duplicate-detection performance (for T-15/T-20): on 5k seeded rows the planner picks a Seq Scan for the trigram `%` query (72 ms) although the GIN index answers it in 5.7 ms when forced (`enable_seqscan=off`), because it mis-estimates `%` selectivity. **Done:** `findSimilarQuestions` runs in a transaction that sets `pg_trgm.similarity_threshold` to the rule's 0.6 and `enable_seqscan = off` locally (both via `set_config(..., true)`), with a `ponytail:` comment in `question.repo.ts`. Forcing the index is fine at 5k rows; revisit on a much larger table. The post-change timing was not re-measured (`docs/perf.md` still quotes the forced-index figure).
- `/api/questions` runs two statements (page + count) with the same WHERE instead of the "one statement" in the plan; both carry the visibility predicate. Done so `total` stays correct when the offset is past the end.
- Search ordering uses `ts_rank` only when a keyword is given; otherwise newest first.
- Two concurrent identical submissions are serialised by an advisory lock on the normalised text, so the second sees the first and is flagged (`duplicates.concurrency.test.ts`); there is still no DB unique constraint by design (IMP-04).
- The duplicate rule has a real false positive: "How would you design a cache in Node.js?" scores 0.64 against "...a rate limiter in Node.js?" and is flagged. Reordered words score 1.00 (trigram ignores order); a typo variant scores 0.74. The override path exists for exactly this.
- The duplicate check runs on create and on edit.
- Concurrent edits: the editor sends the version it opened (`expectedUpdatedAt`); a stale save is refused with 409 `EDIT_CONFLICT` and the person must reapply (`concurrency.test.ts`).
- Web bundle: the main file was 679 kB (203 kB gzipped) before route-level code splitting and is 498 kB (154 kB gzipped) after; the how-it-works page and every admin screen load on demand.
- The Try-it-out cookie flow in Swagger is still untested in a real browser (UI login flow is).
- **Demo accounts panel now fills the password too** (changed in commit 0832f51; earlier it filled only the email and pointed to the README). The password (`DEMO_PASSWORD`, default `Passw0rd!demo`) is compiled into the web bundle whenever `VITE_SHOW_DEMO_ACCOUNTS` is true (build-time; default true in compose, and always on in `vite dev`). Acceptable for a local demo, wrong for anything shared: set it to `false`. `VITE_DEMO_PASSWORD` can override the default but is not passed through the Dockerfile or `compose.yaml`, so in Docker the one-click fill breaks if `SEED_PASSWORD` is changed.
- Built since: a CI workflow (T-24; its first GitHub run failed only on the dependency audit, fixed in T-28), Playwright journeys (T-25), the security review, the walkthrough (`07-poc-walkthrough.md`), the 10k-row performance run and `docs/verification.md` (T-28). Not built, and not claimed as built: Postgres RLS (deferred, ADR-005), error tracking and tracing (Sentry/OpenTelemetry), multi-factor sign-in (built, then removed on request).
