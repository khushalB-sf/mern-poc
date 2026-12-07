# Security review and red-team report

Scope: the API (`apps/api`), the web app (`apps/web`), `compose.yaml`, `nginx.conf`, dependencies.
Method: read the code, then try to break it. Every attack is a test that asserts the **secure** behaviour. A test that failed on the old code is a confirmed finding; it was fixed with the smallest change and the test stays as a regression guard (TDD). Live probes were also sent to the running local stack.

Attack suites: `apps/api/test/security.auth.test.ts`, `security.access.test.ts`, `security.input.test.ts`, `security.http.test.ts`, `apps/web/test/security.xss.test.tsx`. Pure logic: `apps/api/test/unit.test.ts`, `apps/web/test/dropdown.test.tsx`. Run with `npm test -w @qb/api` and `npm test -w @qb/web`; coverage with `npm run test:cov -w @qb/api` (or `-w @qb/web`).

## Threat model (T-43)

The sections below this one list **attacks that were tried**. This section is the other half: **where the edges are and what could go wrong at each one**, so the next attack is found by walking a checklist, not by someone's imagination. The teaching version, with the reasoning, is `docs/201/T-43-security-architecture.md`.

How to read it: every row names the file or test that is the mitigation, so a claim can be checked by opening it (`apps/api/test/security.docs.test.ts` fails if a path named in this file does not exist). **Status** is one of *Mitigated* (a test or the code enforces it), *Partly* (said what is missing), *Open* (not done, with who decides or which ticket), *Accepted* (a decision, with the reason).

### What is being protected, and from whom

| Asset | Why it matters |
|---|---|
| Restricted questions (department-scoped) | The product's whole promise: a person sees only what they are granted |
| Accounts and credentials (password hashes, session and refresh tokens, API keys) | Taking one is taking the person |
| The audit trail | The only evidence of who did what; useless if it can be edited |
| Personal data (email, name; `docs/data-classification.md`) | Legal and trust cost if it leaks, and it must be removable |
| Availability | A question bank nobody can reach is not one |

| Actor | Trusted with |
|---|---|
| Anonymous internet | Nothing: login and health only |
| USER / AUTHOR / REVIEWER | What the policy gives them (`docs/permissions.md`) |
| ADMIN | Everything in the app (one super-role: loophole 1 below) |
| A script holding an API key | At most what its owner may do, read-only (T-34) |
| The operator who deploys | The secrets and the seed: the person who can make a default permanent |
| A developer, a dependency, a base image | Code that runs in CI and in production |

### Trust boundaries

```mermaid
flowchart LR
  subgraph Internet[Untrusted]
    BR[Browser]
    SC[Script with an API key]
  end
  subgraph Host[Our host: one compose project]
    CD[Caddy TLS, optional]
    NG[nginx: static UI and /api proxy]
    API[Express API]
    MG[migrate job]
    PG[(PostgreSQL)]
    RD[(Redis, optional)]
  end
  subgraph Cloud[Outside our network]
    AI[Application Insights, optional]
  end
  subgraph Supply[Supply chain]
    DEV[Developer] --> CI[GitHub Actions] --> IMG[Container images]
    NPM[npm registry] --> CI
    BASE[Docker Hub base images] --> CI
  end
  OP[Operator: .env and compose] -.secrets.-> API
  OP -.secrets.-> MG
  BR -- B1 --> CD --> NG
  BR -- B1 --> NG
  SC -- B6 --> NG
  NG -- B2 --> API
  API -- B3 --> PG
  MG -- B3 --> PG
  API -- B4 --> RD
  API -- B5 --> AI
  OP -. B7 .-> Host
  CI -. B8 .-> Host
```

A boundary is drawn where the **trust level changes**, not where a folder changes. B1 the internet to nginx. B2 nginx to the API. B3 the API to the database. B4 the API to Redis. B5 the API to telemetry (data leaves our network). B6 a script with an API key (a second kind of caller). B7 the operator to the deployment (where a default becomes a deployed secret). B8 the developer to CI to the images.

### STRIDE at each boundary

Spoofing, **T**ampering, **R**epudiation, **I**nformation disclosure, **D**enial of service, **E**levation of privilege. Only threats that apply are listed; the line under each table says which letters were considered and found not to apply.

**B1 Internet to nginx (the browser)**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| S | Credential stuffing, guessing, one email rotated or many | Two login limiters, per IP and email and per IP overall; Argon2id (`apps/api/src/modules/auth/password.ts`; `apps/api/test/security.auth.test.ts` A1) | Mitigated |
| S | A stolen access token keeps working after logout | Token carries the session id, checked on every request (`security.auth.test.ts` A3, R12) | Mitigated |
| S | Weak or breached passwords | Minimum length 8 only; a stronger policy was built and removed at the owner's request (loophole 4) | Accepted |
| T | CSRF from another site | `SameSite=Strict` cookies plus an Origin allow-list (`apps/api/src/http/csrf.ts`; `security.auth.test.ts` A4, A5) | Mitigated |
| T | Stored or reflected XSS, a hostile question | Everything rendered as text; CSP with `script-src 'self'` (`apps/web/security-headers.inc`; `apps/web/test/security.xss.test.tsx`; `apps/api/test/security.input.test.ts` C4) | Mitigated |
| T | Extra fields in a body (mass assignment) | Strict schemas reject unknown and privileged fields (`apps/api/test/security.access.test.ts` B4) | Mitigated |
| R | An admin or author denies an action | Append-only audit trail, row and log line, committed with the change (`apps/api/test/audit.immutable.test.ts`) | Partly: the trail is not shipped to a log store outside the database (loophole 2) |
| I | Learning that a restricted question exists | A question you may not see answers exactly like one that does not exist (`security.access.test.ts` B3) | Mitigated |
| I | Browser or proxy caches per-user JSON | `Cache-Control: no-store` on `/api` (`apps/api/test/security.http.test.ts` D1; `apps/web/nginx.conf`) | Mitigated |
| I | Stack traces, SQL or versions in errors and headers | Generic 500, helmet, no `X-Powered-By`, `server_tokens off` (`security.http.test.ts` D2, D4) | Mitigated |
| I | The demo password shipped in the web bundle | Only built in when `VITE_SHOW_DEMO_ACCOUNTS=true`, which is off by default in compose and in `apps/web/Dockerfile`; checked on real builds (literal present with the flag on, absent with it off) and by `apps/api/test/deploy.defaults.test.ts`. The demo account **emails** are in every bundle: the How-it-works page lists them | Mitigated for the password; Accepted for the emails (they name accounts that exist only if someone seeded) |
| D | A flood of requests, a huge body, an expensive search | Per-user and per-IP limits, `client_max_body_size 200k`, `statement_timeout` (`apps/api/test/ratelimit.test.ts`; `apps/api/test/timeouts.test.ts`; `apps/web/nginx.conf`) | Partly: limits are per process unless Redis is set, and nginx has no `limit_req` (loophole 5) |
| D | A flood of questions buries the reviewers | Duplicate check only | Open: no per-author quota (loophole 3) |
| E | Reading or doing what the role does not allow | One policy module, an admin-route sweep over the whole manifest, a wrong-department sweep (`apps/api/src/policy/index.ts`; `apps/api/test/policy.matrix.test.ts`; `security.access.test.ts` B1, B2) | Mitigated |

Considered, not applicable: none.

**B2 nginx to the API**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| S | A client chooses its own rate-limit identity with `X-Forwarded-For` | `TRUST_PROXY` counts the proxies, default 0; compose sets 1 (`security.auth.test.ts` A2; `security.http.test.ts` D5) | Mitigated |
| E | Reaching the API port directly and skipping nginx's limits and headers | API and database ports bound to `127.0.0.1` (`compose.yaml`, R3) | Mitigated for compose; a different deployment must keep the same rule |
| T | A caller-chosen request id or `traceparent` forges log lines | Request id generated server-side; `traceparent` validated and redacted from the access log (`apps/api/test/trace.attack.test.ts`; `apps/api/src/http/app.ts`) | Mitigated |
| I | Plain http between the browser and nginx when TLS is not configured | HSTS is set by Caddy (`deploy/Caddyfile`, the `tls` profile); Secure cookies need `COOKIE_SECURE=true` | Accepted for local use over http; `COOKIE_SECURE` is the switch, and the API refuses dev-only secrets with it |

Considered, not applicable: R, D (counted at B1; the proxy adds no new surface).

**B3 The API to PostgreSQL (and the `migrate` job)**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| T | SQL injection | Parameterised queries only; `$queryRawUnsafe` banned by lint and by a test (`eslint.config.js`; `apps/api/test/hardening.test.ts`; `security.input.test.ts` C1) | Mitigated |
| T | The audit trail is edited or deleted | Trigger refuses `UPDATE` and `DELETE` (`apps/api/prisma/migrations/20261124090000_audit_append_only/migration.sql`; `audit.immutable.test.ts`) | Mitigated; `TRUNCATE` is not covered (privileges, loophole 6) |
| T | A half-finished change leaves data and audit out of step | Audit written in the same transaction as the change (`apps/api/test/concurrency.partial-failure.test.ts`) | Mitigated |
| I | **A backup file holds every hash and every personal field, unencrypted** | `scripts/backup.sh` writes a plain custom-format dump to the current directory | Open: encrypt, restrict permissions, set a retention (owner decision; no ticket yet) |
| I | The database is reachable from the network, or the link is not encrypted | Published on `127.0.0.1` only; `sslmode` is not set because the database is on the compose network | Partly (loophole 6) |
| D | A slow query or a silent database holds connections for ever | Connect timeout 2 s, statement timeout 15 s, a 503 for a busy database (`apps/api/test/budget.test.ts`, `timeouts.test.ts`) | Mitigated |
| E | A bug in the API becomes arbitrary change in the database | The API's database role can also change the schema; row-level security is a spike only (`docs/spikes/rls.md`) | Open: least-privilege role and RLS (loophole 6) |

Considered, not applicable: S (the database is reached over a private network with a password the operator sets).

**B4 The API to Redis (optional)**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| D | Redis is down or slow and takes every request with it | Circuit breaker with an in-memory fallback; requests keep their per-process limit (`apps/api/src/http/breaker.ts`; `apps/api/test/breaker.test.ts`, `drill.test.ts`) | Mitigated |
| T | Someone with Redis access resets counters | Redis holds rate-limit counters only; no session, token or question data (`apps/api/src/http/redisStore.ts`) | Accepted: the worst case is a lifted rate limit |
| I | The login limiter's key contains the email address | Keys live one window (a minute) and hold no password or token | Accepted, classified in `docs/data-classification.md` |

Considered, not applicable: S, R, E.

**B5 The API to telemetry (Application Insights, off by default)**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| I | Question text, an email or a search term leaves our network inside a trace | Spans carry no payload; the query string is scrubbed on every span; a test sends canaries through the real export path (`apps/api/src/telemetry.ts`, `apps/api/src/spans.ts`; `apps/api/test/telemetry.exporter.test.ts`) | Mitigated |
| I | The connection string (it holds the instrumentation key) leaks | Never logged or echoed in an error (`apps/api/src/config/env.ts`) | Mitigated |
| D | The exporter blocks shutdown or floods the endpoint | Sampling is our own rate limit; the exporter cannot stop the process exiting (`telemetry.exporter.test.ts`) | Mitigated |
| I | How long Application Insights keeps what it received | Set in Azure, not in this repository | Open: name the setting in the deployment runbook |

Considered, not applicable: S, T, R, E.

**B6 A script with an API key**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| S | A leaked key | The secret is shown once and only its SHA-256 is stored; keys expire and can be revoked; a deactivated or deleted owner revokes theirs (`apps/api/src/modules/keys/keys.ts`; `apps/api/test/apikeys.test.ts`) | Mitigated |
| E | A key does more than a person could | Default-deny allow-list of read routes, and always capped by the owner's rights right now (`apikeys.test.ts` "default-deny", "never exceeds its owner") | Mitigated |
| R | A key is made or revoked unseen | Both are audited (`apikeys.test.ts` "audit and the limits") | Mitigated |
| I | The key is written to a log | `Authorization` is redacted in the access log (`apps/api/src/http/app.ts`) | Mitigated |
| D | One script hammers the API | Own rate limit (`apikeys.test.ts`) | Mitigated |

Considered, not applicable: T (keys are read-only).

**B7 The operator to the deployment**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| S, E | The published demo password used to be the default of a stack started with nothing configured | There is no default now: `SEED_ON_START=true` without a `SEED_PASSWORD` is refused (the `migrate` job exits 1 and the API never starts), only the `migrate` job is given the password, and https plus the published value is still refused (`compose.yaml`, `apps/api/src/config/env.ts`, `apps/api/src/seed/run.ts`; `security.auth.test.ts` A7; `apps/api/test/deploy.defaults.test.ts`; run on the real migrate image: exit 1 and 0 users, then 11 users once a password is written down) | Mitigated. Residual: someone who copies `.env.example` to a real deployment has written the published password down themselves; no check can tell that from a choice. `.env.example` now says DEMO ONLY |
| S | Dev-only JWT secrets reach a real deployment | The API refuses them when `COOKIE_SECURE=true` (`security.auth.test.ts` A7) | Mitigated for https; Accepted over http (local) |
| I | A secret committed to git | `.env` is ignored; gitleaks scans the **whole history** on every push, pull request and weekly (`.github/workflows/ci.yml`, job `secrets`); clean on this repo, red on a planted token | Mitigated: green on GitHub (PR #12: 118 commits scanned, no leaks) |
| I | Secrets are visible in `docker inspect` and the process environment | Compose passes them as environment variables | Accepted for this scope; a real deployment uses its platform's secret store |
| T | The migration tooling's vulnerabilities reach the serving image | Migrations run from a separate `migrate` image; the runtime image has no Prisma CLI (`apps/api/Dockerfile`) | Mitigated |
| E | No admin left after two admins act at once | Active admins locked and counted in the transaction (`security.auth.test.ts` A8) | Mitigated |

Considered, not applicable: R, D.

**B8 The developer to CI to the images (supply chain)**

| | Threat | Mitigation (evidence) | Status |
|---|---|---|---|
| T | A malicious or vulnerable dependency | Exact versions and a lockfile; `npm audit` fails the build on critical (`.github/workflows/ci.yml`); Dependabot opens weekly update pull requests to `dev` for npm, Actions and base images (`.github/dependabot.yml`) | Partly: the known highs in the Prisma tooling (`effect`, `deepmerge-ts`, `mysql2`) are accepted and reported on every run; Dependabot has not opened one yet |
| T | A vulnerable package in a base image | Trivy scans the three images and fails on a fixable CRITICAL (`.github/workflows/ci.yml`, job `images`). First scan found two: npm's bundled `cross-spawn` in the node image (npm removed from the runtime and migrate images, `apps/api/Dockerfile`) and `brotli-libs` in the nginx image (`apk upgrade`, `apps/web/Dockerfile`) | Mitigated: green on GitHub (PR #12), three images clean at CRITICAL |
| I | A committed secret reaches the repository | See B7: the same `secrets` job | Mitigated: green on GitHub (PR #12: 118 commits scanned, no leaks) |
| E | A compromised workflow step reaches the repository | `permissions: contents: read`; first-party actions only, pinned by tag (`ci.yml`) | Partly: tags can move; pinning by commit and signing images are not done |
| R | Which commit built this image | Not recorded: no SBOM, no provenance | Open (no ticket) |

Considered, not applicable: S, D.

### The residual risks, ranked

The rows above that are not *Mitigated*, in the order I would fix them: (1) unencrypted backups holding every hash and personal field (B3); (2) one super-role admin and an API database role that can change the schema (loopholes 1 and 6 below); (3) HIGH findings that are reported but do not fail the build (six Debian packages and three Prisma-tooling packages in the API image today); (4) supply-chain provenance and pinned action commits (B8); (5) someone copying `.env.example` to a real deployment, the one way left to publish the demo password.

## Result in one table

| ID | Severity | Finding | Evidence (test) | Status |
|---|---|---|---|---|
| R1 | High | Login rate limit was per IP **and email**, so trying a different email each time was unlimited: credential stuffing, and every guess costs an Argon2 hash (CPU/memory DoS) | `A1 login flood` | **Fixed**: second limiter per IP across all emails (`RATE_LIMIT_LOGIN_IP_PER_MIN`, default 30) |
| R2 | High | `trust proxy 1` hard-coded, so a client reaching the API port directly chose its own rate-limit key with `X-Forwarded-For` | `A2 X-Forwarded-For spoofing` | **Fixed**: `TRUST_PROXY` (default 0); compose sets 1 for nginx |
| R3 | High | Postgres (5436) and the API (4000) were published on every interface, bypassing nginx and its headers | `docker ps`, `compose.yaml` | **Fixed**: both bound to `127.0.0.1`; only the web port is public |
| R4 | High | Two admins demoting/deactivating/deleting each other at the same moment left **zero admins** (each request passed its own check) | `A8 last admin` | **Fixed**: active admins locked (`FOR UPDATE`, id order) and counted in the transaction, `409 LAST_ADMIN` |
| R5 | Medium | A NUL byte (`\u0000`) in any string (search, question, notes, names) reached Postgres and became an unhandled **500** | `C1`, `C3` NUL tests | **Fixed**: one gate (`http/nul.ts`) returns `400` for any NUL in body or query |
| R6 | Medium | A validly signed token with a non-UUID subject (or refresh `jti`/family) caused a database error (**500**) instead of 401 | `A3 not a UUID` | **Fixed**: ids validated at the token boundary (`tokens.ts`) |
| R7 | Medium | Authenticated, per-user JSON had no `Cache-Control`, so browsers and shared caches could store and replay it (back button after logout, proxy caches) | `D1` | **Fixed**: `Cache-Control: no-store` on `/api` (API and nginx) |
| R8 | Medium | Seeding demo accounts with the published default password was allowed on an https (`COOKIE_SECURE=true`) deployment | `A7` | **Fixed**: the API refuses to start (same pattern as the dev-only JWT secret guard) |
| R9 | Medium | Swagger (the whole API contract) defaulted to **on in production** | `D5` | **Fixed**: default is off when `NODE_ENV=production`; `.env.example` turns it on for the local demo |
| R10 | Medium | Runtime dependency advisories: `body-parser` (high), `qs`, `fast-uri` | `npm audit` | **Fixed** with a non-forced `npm audit fix` (lockfile only); all tests re-run |
| R11 | Low | nginx advertised its version and accepted unbounded request bodies | `nginx.conf` | **Fixed**: `server_tokens off`, `client_max_body_size 200k` (config verified with `nginx -t`) |
| R12 | Medium | An access token kept working after logout until it expired (up to 15 minutes): it was stateless and not tied to a session | `A3 an access token dies with its session` (was `it.fails`) | **Fixed**: the token carries the session id (`sid`, the refresh-token family) and each request checks that session is still live, in the same query that loads the user |
| G2 | Low | Remaining `npm audit` items are the Prisma CLI's transitive `deepmerge-ts`/`mysql2`/`@prisma/config`. `--force` would downgrade Prisma to 6 | `npm audit` | **Accepted**, re-check when Prisma 7 ships a patch |

## What I tried that did NOT work (verified secure, kept as regression tests)

- **Authorization sweep (BFLA):** every `/api/admin/*` route in the manifest: anonymous 401, every non-admin role 403, admin passes the gate. Authors/reviewers/readers cannot create, edit others' questions, review (incl. their own), promote themselves, or grant themselves departments.
- **Existence oracles:** a question or department you may not see is byte-identical to one that does not exist on GET, history, PATCH, DELETE, review, create, search-by-department. The duplicate check never reveals a restricted question. Other teams' departments and technologies are never listed.
- **Mass assignment:** `status`, `authorId`, `id`, `deletedAt`, `archivedAt`, `departmentId` (on edit) are rejected with 400 on questions and admin bodies (strict schemas).
- **Soft-delete leaks:** deleted questions/departments/users and archived technologies are gone on every read path, even for admins; sessions of deleted users die; restore routes are admin-only and only for things actually deleted; restoring a department does not widen anyone's access.
- **Tokens:** `alg=none`, wrong secret/issuer/algorithm, refresh used as access (and the reverse), tampered subject, replayed refresh token (family revoked), password reset / deactivate / delete revoke refresh families at once.
- **CSRF:** `Origin: null`, other port/scheme, look-alike hosts, upper-cased origin, method-override headers.
- **Injection:** SQL and tsquery payloads in search (`'; DROP TABLE`, `pg_sleep`, operators), query-parameter abuse (negative/huge/duplicate/array/`__proto__`), prototype pollution, deep JSON, oversized bodies (413), wrong content types, log forging with newlines/escape codes.
- **XSS (browser):** question text/notes/review notes, history actors, user, department and technology names are rendered as text in list, detail, history, admin pages and dialogs; no `javascript:` links; no tokens in `localStorage`/`sessionStorage`; a `?from=` style parameter cannot redirect off site.
- **Errors and headers:** no stack/SQL/path leakage in any error body, generic 500, helmet headers, no `X-Powered-By`, no CORS headers for foreign origins, request ids generated server-side.
- **Secrets:** `.env` is git-ignored; a scan of git history found no committed keys or tokens (only the documented dev-only placeholders in `.env.example`).

## Live probes (local dev stack, before/after the fixes)

| Probe | Before | After |
|---|---|---|
| 8 logins, one email, rotating `X-Forwarded-For` (limit 5/min) | all allowed (limiter reset each time) | 5 x 401 then 429 |
| 36 logins, 36 different emails from one IP | all allowed | 429 after 30 |
| `Cache-Control` on `/api/*` | absent | `no-store` |
| Cross-origin preflight | no CORS headers | no CORS headers |
| `POST` with `Origin: https://evil.example` | 403 | 403 |
| Published ports (`docker ps`) | `0.0.0.0:5436`, `0.0.0.0:4000` | config now `127.0.0.1` (applies when the stack is recreated with `docker compose up -d`) |

## Loopholes and the better approach (ranked), with status after the follow-up round

Status key: **Done** = built and covered by a test; **Open** = not done. Where a test could not prove it (needs real infrastructure) the status says what was and was not run.

1. **Admin is one super-role (Medium).** Deleting a department, resetting passwords and promoting users need one account. Better: MFA (TOTP/WebAuthn) for admins, and a second approver (or at least an email notification) for destructive admin actions. The audit log already records them.
   **Status: Open.** Two-factor sign-in (TOTP) was built and then removed at the project owner's request, so admins sign in with a password only. The second approver for destructive admin actions was not built. Mitigation that exists: every admin action is in the append-only audit trail, and the last active admin cannot be removed or demoted.**
2. **Audit log is writable by the app (Medium).** `audit_event` can be edited or deleted with the application's database role. Better: grant only `INSERT`/`SELECT`, or add a trigger that rejects `UPDATE`/`DELETE`; ship the stream to an external log store.
   **Status: Done.** A database trigger refuses `UPDATE` and `DELETE` on `audit_event` (`audit.immutable.test.ts`); admins can browse and export the trail. Shipping it to an external log store is not done.**
3. **Review-queue flooding (Medium).** Any author can submit up to the API rate limit per minute, burying reviewers. Better: a per-author quota of pending questions and a daily cap, with the existing duplicate check as the first filter.
   **Status: Open.** No per-author quota. Reviewers do get a queue count, and the duplicate check runs on create and edit.**
4. **Passwords (Medium).** Length 8 is the only rule, and the demo password is public. Better: minimum 12, check against a breached-password list (k-anonymity API or a local list), force change on first login for admin-created accounts.
   **Status: Open.** A stronger password policy and a forced change were built and then removed at the project owner's request: the rule is again a minimum of 8 characters (12 for `ADMIN_PASSWORD`), set by admins, and the demo password remains public unless the demo seed is off.**
5. **Rate limits are per process and in memory (Low until scaled out).** Better: a shared store (Redis) and `limit_req` in nginx for `/api/auth/` as a second layer.
   **Status: Done, behind config.** `REDIS_URL` moves the counters to Redis (verified with a real Redis: two app instances share one allowance, and requests pass when Redis is unreachable). The nginx `limit_req` second layer is not done.**
6. **Database hardening (Low).** Add `statement_timeout` (stops a pathological search holding a connection), `sslmode=require` if the database is ever off-host, a least-privilege database role for the API (no DDL), and row-level security later (deferred in ADR-005).
   **Status: Partly done.** `statement_timeout` is set (`DB_STATEMENT_TIMEOUT_MS`, tested), and so is a connection timeout (`DB_CONNECT_TIMEOUT_MS`, T-41: a silent database no longer holds a request for ever). `sslmode`, a least-privilege database role and row-level security are not done.**
7. **Retention (Low).** Expired refresh tokens are never purged (table grows); soft-deleted users keep their email forever. Better: a nightly purge job and an anonymisation step for erasure requests.
   **Status: Mostly done (T-43).** A purge job removes expired and revoked refresh tokens (tested). A deleted user can be restored for 30 days and is then **anonymised in place** (email, name and password hash), by the same six-hourly timer, safe to run twice or from two processes (`apps/api/test/retention.test.ts`). New audit events carry ids, not emails or names. Every column now has a class, a retention and an erasure in `docs/data-classification.md`, and a test fails if one is missing. **Not done, and a decision for the owner:** audit rows written before T-43 may still hold emails and cannot be edited (the append-only trigger), and the access log records search text and IP addresses (T-39 kept that on purpose).
8. **Container supply chain (Low).** `prisma` (CLI) is a runtime dependency only to run migrations. Better: run migrations from a separate build stage so the CLI and its vulnerable transitive packages are not in the runtime image.
   **Status: Done.** Migrations run in a separate `migrate` image target; the built API image was inspected and has no Prisma CLI. The four high advisories that remain in `npm audit` are in the CLI's tooling.**
9. **CI (Low).** No pipeline yet. Better: run `npm test`, `npm audit --omit=dev`, lint and a secret scan on every push (the suites here run in about 40 seconds).
   **Status: Done, and green on GitHub** (T-24; its first run failed only on the dependency audit, fixed in T-28; the pull requests since then ran green). T-43 added a secret scan over the whole history (gitleaks), an image scan of the three images (Trivy) and Dependabot. The secret and image scans were green on their first GitHub run (PR #12). Dependabot only reads its configuration from the default branch (`main`), so it is inactive until `dev` is merged there.

## Test inventory and coverage

Counts change with every commit, so run the suites rather than trusting a number here: `npm test -w @qb/api`, `npm test -w @qb/web`, `npm run e2e -w @qb/web`. At the time of the first security round the API had 278 tests and the web 156; the API coverage was 98.9% statements / 95.0% branches and the web 93.6% / 87.8% (`npm run test:cov`, excluding seed, server entry and the generated client).

Kinds of test now in the repo: unit (no database), integration (supertest against the isolated `qb_test` database, no mocks), the attack suites (`security.*.test.ts`), property tests (`fast-check`), an OpenAPI contract test, mutation testing (Stryker) and end-to-end tests in real Chromium (own database and ports).
