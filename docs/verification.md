# Verification report (T-28)

This is the closing check for the Interview Question Bank: for every requirement in [01-requirements-analysis.md](01-requirements-analysis.md), is it **verified**, with what, and when.

**Rule for this file:** a row says *Verified* only if something was **run on 2026-12-01 on the commit below** and passed. Anything we did not run says *Not verified*, with the reason. A document that claims more than was checked is worse than a short one.

- Commit checked: branch `feat/T-28-close-the-gaps` at `26e1382` (cut from `dev`; the app code is identical to `dev`, the branch adds docs, a lockfile bump and a perf script).
- Machine: Apple-silicon Mac, Docker Desktop, Node 22.19, PostgreSQL 17.12 (Docker).

## What was run

| Check | Command | Result |
|---|---|---|
| Lint | `npm run lint` | clean |
| Types | `npm run typecheck` | clean |
| API tests (real Postgres, no mocks) | `npm test -w @qb/api` | 30 files, **628 passed, 1 skipped** |
| API Redis rate-limit store (the 1 skipped test) | same file with `REDIS_TEST_URL` pointing at a throwaway Redis container | **3 passed** (the skip is only "no Redis available") |
| Web tests | `npm test -w @qb/web` | 27 files, **242 passed** |
| Production builds | `npm run build -w @qb/api` and `-w @qb/web` | both succeed |
| Browser journeys | `npm run e2e -w @qb/web` (real Chromium, own database `qb_e2e`, ports 14001/15174) | **11 passed** |
| Clean-clone start (OPS-01) | `git clone` into a new folder, `cp .env.example .env` with other ports, `docker compose -p qbverify up -d --build`; then `down -v --rmi local` | stack healthy, migrated, **1,507 questions seeded**; `/api/health` 200 directly and through nginx; demo login returns both cookies. Torn down; the dev stack was not touched |
| Performance at 5,000 and 10,000 rows | `npm run perf -w @qb/api` on scratch databases | see [perf.md](perf.md) |
| GitHub Actions | first-ever run, push to `main` | **Red**, one step: "Dependency audit (critical)" (`cross-spawn`). Everything else in that run, including API and web tests and both builds, passed. Fixed on this branch; **a green run is not yet confirmed** because it needs a push |

## Requirement by requirement

Test names are the `describe`/`it` titles in the named file. "File" means the whole file passed today but the mapping to this ID is by topic, not by an ID in the title.

### Functional

| ID | Verdict | Evidence |
|---|---|---|
| FR-01 create a question | Verified | `questions.write.test.ts` "POST /questions: FR-01, FR-02, FR-15" |
| FR-02 many tags per category and category per question | Verified | same describe: "creates a question with tags across categories and records who/when" |
| FR-03 filter: OR within a category, AND across | Verified | `visibility.test.ts` "OR within a category, AND across categories" |
| FR-04 filtering runs in the database as one query | Verified | One statement by construction (`question.repo.ts`); index use shown by EXPLAIN at 5k and 10k rows in [perf.md](perf.md) (`question_search_idx`, `question_created_at_id_idx`) |
| FR-05 keyword over text **and** notes | Verified | `visibility.test.ts` "keyword matches question text and answer notes" |
| FR-06 keyword and filters compose | Verified | `visibility.test.ts` "keyword and filters intersect" |
| FR-07 restricted questions visible only with a grant | Verified | `visibility.test.ts` SEC-04 describe and "a user granted for one client sees that client plus global, never the other client" |
| FR-08 grants exist as data | Verified | Schema `department_grant`; clean-clone seed created 11 users and 6 departments with grants; `visibility.test.ts` uses them |
| FR-09 author edits only their own | Verified | `questions.write.test.ts` "PATCH /questions/:id: AUTH-03 edit matrix (direct by ID)" |
| FR-10 reviewer may edit any visible entry | **Superseded** | Revision §9 of the requirements changed this: a reviewer **decides** (approve/reject with a note) and cannot edit. Verified as built by `review.test.ts` (27 tests) and the AUTH-03 matrix. The original FR-10 wording is no longer the requirement |
| FR-11 everyone else read-only, enforced by the API | Verified | AUTH-03 matrix (direct-by-ID attempts by a read-only user) |
| FR-12 near-duplicate check | Verified | `questions.write.test.ts` "duplicate detection: FR-12, FR-13, FR-14" |
| FR-13 duplicate rule documented | Documented | ADR-007 in [02-technology-selection.md](02-technology-selection.md); not re-read today |
| FR-14 false-positive override path | Verified | same describe; also `duplicates.concurrency.test.ts` (8 tests: two simultaneous identical submissions, and editing into a duplicate) |
| FR-15 who/when on every add and edit | Verified | `questions.write.test.ts` "FR-15" and "records who/when for each real change..."; `audit.immutable.test.ts` (the audit table refuses UPDATE and DELETE) |
| FR-16 read one question and its history | Verified | `questions.write.test.ts` "history lists creation then edits in order, with actor and time" |
| FR-17 stable pagination | Verified (offset paging only) | `visibility.test.ts` "FR-03..FR-06, FR-17". **Offset paging is what is verified today.** T-30 replaces it with cursor paging; see [201/T-30-cursor-pagination.md](201/T-30-cursor-pagination.md) once merged |
| FR-18 list categories and tags | Verified | `visibility.test.ts` "GET /tags is the same global taxonomy for everyone and carries no counts" |

### Security, validation, audit

| ID | Verdict | Evidence |
|---|---|---|
| SEC-01 bad input rejected before business logic | Verified | `visibility.test.ts` "authentication and validation (SEC-01, SEC-02)"; `security.input.test.ts` (55 tests: injection, hostile strings, parameters, bodies) |
| SEC-02 no anonymous path | Verified | `hardening.test.ts` "SEC-02: there is no anonymous path" (route sweep); `security.access.test.ts` admin-route sweep |
| AUTH-03 role x own/other matrix, direct by ID | Verified | `questions.write.test.ts` AUTH-03 describe |
| SEC-04 no existence leak through search | Verified | `visibility.test.ts` "SEC-04: ... cannot tell restricted questions exist" (parameterised over query shapes) with a positive control that proves the zero results are not vacuous |
| NFR-01 usable at thousands of rows, no load-all-and-filter | Verified | [perf.md](perf.md): 10,000 rows, every scenario single-digit to low-tens of ms **except deep offset paging** (11 ms p50, a known cost, the reason for T-30). Run on cloned data, see the caveats there. Not a load test |
| AUD-01 add, edit and rejected duplicate leave a trace | Verified | `questions.write.test.ts` "edits and history: FR-15, AUD-01"; `audit.viewer.test.ts` |
| OPS-01 starts with `docker compose up` from a clean clone | Verified | Clean-clone run in the table above |

### Implied requirements

| ID | Verdict | Evidence |
|---|---|---|
| IMP-01 visibility on every read path | Verified | `visibility.test.ts`; `questions.write.test.ts` "IMP-01: history of a restricted question is the same 404 as a random id"; `hardening.test.ts` architecture guard (only `question.repo.ts` touches the question tables) |
| IMP-02 invisible = nonexistent (same 404) | Verified | `visibility.test.ts` "IMP-02: a restricted question by ID looks exactly like a nonexistent one"; `security.access.test.ts` "B3 no existence oracle" |
| IMP-03 visibility first, then role | Verified | `questions.write.test.ts` "IMP-03: losing the grant revokes edit rights..." |
| IMP-04 duplicate check sees only visible rows; no unique constraint | Verified | `questions.write.test.ts` duplicate describe (restricted near-duplicates neither flagged nor leaked) |
| IMP-05 client set at creation only | Verified | `questions.write.test.ts` "IMP-05: a client can be set only with a grant..." and "...cannot be changed or added by anyone" |
| IMP-06 fixed taxonomy | Verified (file level) | Unknown category or tag is a 400: `visibility.test.ts` validation describe and `security.input.test.ts` |
| IMP-07 rejected duplicate audited without a question row | Verified (file level) | `questions.write.test.ts` duplicate and audit describes (event type `DUPLICATE_REJECTED`) |
| IMP-08 unpermitted `clientId` filter behaves like a missing client | Verified (file level) | SEC-04 describe covers the `clientId` filter shape |

### Recommended additions

| ID | Verdict | Evidence |
|---|---|---|
| R-01 Zod validation | Verified | as SEC-01 |
| R-02 Argon2id and JWT | Verified | `auth.test.ts` (28), `security.auth.test.ts` (35) |
| R-03 helmet, CORS, rate limits | Verified | `security.http.test.ts` (16), `ratelimit.test.ts` (8), `ratelimit.store.test.ts` (3 with Redis) |
| R-04 structured logs with request ids and redaction | Verified | `observability.test.ts` (8) |
| R-05 Postgres row-level security | **Not built** (spiked, deliberately deferred) | Spiked on 2026-12-02 (`docs/spikes/rls.md`, `npm run rls-spike -w @qb/api`): same answer as the app's rule for 150 users, but it bypasses for the current DB role, duplicates the rule in SQL and made keyword search 10 to 50 times slower at 10,000 rows. ADR-005 stands (addendum). Substitutes: the architecture-guard test, the policy module and the wrong-department sweep (T-34) |
| R-06 OpenAPI document | Verified | `docs.test.ts` (9), `contract.test.ts` (4): every real response matches the documented schema |
| R-07 CI | **Partially verified** | Written, and it ran on GitHub: every step passed except the dependency audit. The fix is on this branch. **Green on GitHub is unconfirmed until this is merged and re-run** |
| R-08 UI | Verified | 242 web tests; 11 browser journeys; accessibility scans in `a11y.test.tsx` and in the browser journeys |

## Not verified, and why

- **GitHub Actions green.** See R-07.
- **Mutation testing** (`npm run mutate`). Not run in this pass; it runs weekly in CI. The earlier figure (~92%) in the README is from a previous run.
- **Load or concurrency performance.** Only single-client latency was measured (T-44 covers load).
- **Swagger "Try it out" cookie flow in a real browser.** Server side is covered by a test; the manual browser check was not repeated.
- **The un-forced duplicate-check plan at 10k rows.** Not measured; see [perf.md](perf.md).
- **6 *high* dependency advisories.** Below the CI gate (critical-only), listed and explained in [201/T-28-close-the-gaps.md](201/T-28-close-the-gaps.md) and [06-security-review.md](06-security-review.md).

## Corrections found while verifying

| Statement | Reality | Fixed in |
|---|---|---|
| `05-progress.md`: "5,004 unique questions" | The seed makes about **1,507** (1,500 requested plus fixtures and review demos). Its vocabulary tops out near 1,840 even if asked for more | `05-progress.md` |
| `05-progress.md` and `04-task-plan.md`: T-24 CI, T-25 Playwright "not started"; walkthrough "not written" | All exist: `.github/workflows/ci.yml`, `apps/web/e2e`, `docs/07-poc-walkthrough.md` | both files |
| `perf.md`: "Not yet measured at 10k" | Measured, with a repeatable script | `perf.md` |
