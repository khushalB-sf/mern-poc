# T-43 · Security architecture: write down who can attack what, scan for it in the pipeline, and know where the personal data is

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 modules practised:** 2.6 *Security* (scanning in the pipeline, secrets) and 3.6 *Security architecture* (threat model, trust boundaries, data classification).
**Branch:** `feat/T-43-security-architecture` (cut from `dev`). **One commit per Zoho subtask**, in this order: (1) STRIDE threat model with trust boundaries → (2) CI: image scanning, secret scanning, Dependabot → (3) classify personal data and set retention → (4) remove the demo-password default from the production path.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions were written *before* the code. The sections after them (what changed from the plan, results, gotchas) are filled in as the work finishes.

## The problem in plain words

`docs/06-security-review.md` is a good *list of attacks that were tried*. It answers "what did we test?". It does not answer the questions a security reviewer asks first:

- **Where are the edges?** Which parts of the system trust each other, and which must treat each other as hostile? (A *trust boundary* is a line across which data moves from a place you control to a place you do not, or the reverse.)
- **What could go wrong at each edge, in a systematic way** and not just the attacks someone happened to think of? (That is what **STRIDE** is for: a checklist of six kinds of threat to walk across every boundary.)
- **Who finds the next problem?** Today a human does, once. A pipeline should do it on every push: a leaked key in a commit, a vulnerable library in an image.
- **Where is the personal data, how long do we keep it, and can we get rid of it?** The repo says "anonymisation of deleted users is not done" and has an append-only audit log that, on the face of it, can never forget anything.
- **Is there a default that is only safe on a laptop?** The demo accounts share a password that is printed in the README. If a default of that kind reaches a real deployment, the deployment is open.

## What the system does today (confirmed, not assumed)

Read from the code before deciding anything:

- `compose.yaml` runs the API with `NODE_ENV: production` and `SEED_PASSWORD: ${SEED_PASSWORD:-Passw0rd!demo}`. So a stack started with nothing configured has the published password *as its default*. The only guard (`apps/api/src/config/env.ts`) trips when **both** `COOKIE_SECURE=true` and `SEED_ON_START=true`. Over plain http (the compose default) it does not trip.
- `audit_event` is append-only (a trigger refuses `UPDATE` and `DELETE`). Its `payload` holds an **email** for `USER_CREATED`, `USER_DELETED`, `USER_RESTORED`, and **name and email, old and new** inside `USER_UPDATED.changes`. Question text sits in `QUESTION_CREATED`, `QUESTION_DELETED`, `DUPLICATE_*`.
- Soft-deleted users keep their email and name for ever. Hard delete is impossible on purpose: audit rows and questions point at the user with `ON DELETE RESTRICT`.
- The only CI scanner is `npm audit --audit-level=critical`. Nothing looks at the container images (the OS packages in `node:22-bookworm-slim` are not in `package-lock.json`) and nothing looks for committed secrets.

## Decision 1: the threat model lives *in* `06-security-review.md`, with evidence on every row

**What.** A new section at the top of `docs/06-security-review.md`: a diagram of the trust boundaries, then a STRIDE table (one row per boundary, one cell per letter) in which **every mitigation names a file or a test that exists**, and every threat that is *not* mitigated says so and points at the ticket that will. A test fails if a path named in the document does not exist.

**Why.** A threat model that is a PDF nobody can check goes stale in a month. A table whose cells are links into the code can be checked by a machine, and a stale one fails the build. The ticket also asked to *extend* the existing file, so there stays one place to read.

**How.** Boundaries are drawn where the *trust level changes*, not where the folders change:

1. Browser → nginx (the internet is hostile; the person is only *probably* who they say)
2. nginx → API (nginx is trusted to strip and forward; the API must not believe `X-Forwarded-For` unless told how many proxies there are)
3. API → PostgreSQL (the database trusts the API's role completely: a bug in the API is a bug in the database)
4. API → Redis (optional; must fail soft, T-41)
5. API → telemetry (Azure Application Insights: data leaves our network)
6. Scripts → API with an API key (a second kind of caller, T-34)
7. Operator → the deployment (`.env`, compose, the seed: where a *default* becomes a *deployed secret*)
8. Developer → CI → image registry (the supply chain: npm, base images, GitHub Actions)

**Rejected.** *A separate threat-model file.* Two documents drift apart. *A full tool-driven model (OWASP Threat Dragon, a `.json` diagram).* More ceremony than a seven-row table the team will actually maintain. *DREAD scoring.* False precision; the repo already ranks by High/Medium/Low.

## Decision 2: scanning is three jobs, each gated at the level that is true today

**What.** (a) **gitleaks** over the whole git history, (b) **Trivy** over the three images this repo builds (`api` runtime, `migrate`, `web`), (c) **Dependabot** for npm, GitHub Actions and the Dockerfiles' base images.

**Why each gate is where it is.** A gate that is red all the time teaches people to ignore it. `ci.yml` already says: the Prisma CLI's four known *high* advisories live in the `migrate` image only, and only *critical* fails the build. The image gate copies that policy: **fail on CRITICAL that has a fix available; print HIGH**. The point of writing this down is that "we accept this" is a decision with an owner, not a log line.

**How.** Both tools run as their official container (`docker run …`), so the *same command* works on a laptop and in CI, and there is no third-party GitHub Action in the chain that could itself be compromised or need a licence. The secret scan needs `fetch-depth: 0`, because the default checkout is shallow (one commit), and a scan of one commit says nothing about history. A scanner that has never gone red proves nothing, so each gets a **positive control**: plant a fake secret / scan an image known to be vulnerable, and show it fail.

**Rejected.** *`gitleaks/gitleaks-action`.* Needs a licence key for organisation repos and adds a dependency; the container does the same job. *Failing on HIGH.* Permanently red (see above). *Uploading SARIF to GitHub code scanning.* Needs extra permissions (`security-events: write`) and a feature that depends on the repo's plan; the job log is enough here.

## Decision 3: classify every column, and make the classification a test

**What.** `docs/data-classification.md`: one row per database column (`app_user.email`, …) and per place personal data leaves the database (logs, telemetry, the audit payload, CSV export), with a **class**, the **purpose**, the **retention** and how it is **erased**. A test fails if a column exists in `schema.prisma` and not in the document, or the other way round.

**Why.** An inventory of "where is the PII" is only true on the day it is written. The repo already has a test that compares the database diagram with the schema; the same trick keeps this honest, so the next person to add `phone` to `app_user` is stopped by a red test until they decide what class it is and how long it is kept.

**The hard part: the audit log cannot forget.** The audit trigger is a *guarantee* (the trail cannot be edited, even by us) and it is tested. Personal data written into it can therefore never be removed. Two things follow, and both are decisions:

- **Forward: minimise.** New audit rows carry the user's **id**, not their email or name. The id is enough to find the user, and the *user row* is where the personal data lives and can be anonymised. `USER_UPDATED` records *which fields changed*, not their old and new values.
- **Backward: do not rewrite history in this ticket.** Existing rows may hold emails. Removing them means disabling the trigger for one migration, which weakens the one property the audit log exists for, and cannot be undone. That is the owner's call, so the document says plainly "pre-T-43 rows may contain emails; scrubbing needs an explicit decision" and the final report asks.

**Retention (policy numbers, written so they can be changed in one place).**

| Data | Kept | Then |
|---|---|---|
| A **soft-deleted user** | 30 days (the window in which an admin can restore) | **anonymised in place**: email → `deleted-<id>@anonymised.invalid`, name → `Deleted user`, password hash replaced by an unusable one. The row stays because audit and questions point at it. |
| Refresh tokens | already purged by `purgeExpiredTokens`: 7 days after expiry, 30 after use or revoke | deleted |
| Idempotency keys | 24 h (T-42) | deleted |
| Audit events | for the life of the system, by design | never edited; payload minimised going forward |
| Logs, traces | **not controlled by this repo**: they live in the platform's log store and in Application Insights | the document names the setting to configure there, and says it is not enforced here |

**How (anonymisation).** One function, `anonymiseDeletedUsers(db, now)`, next to the two existing purges in `apps/api/src/maintenance.ts`, run by the same six-hourly timer. It must be **safe to run twice and from two processes**: its `WHERE` clause only selects rows that are old enough *and not already anonymised*, so a second run finds nothing. (T-45 exists because that timer runs once per API replica.) `restoreUser` refuses a user past the window, by *time*, not by "was the job run yet", so correctness does not wait for the timer (the same idea as T-42's expired keys).

**Rejected.** *A new `anonymised_at` column.* Not needed: "deleted more than 30 days ago" is already the fact. A column would also have to be added to the database diagram page and its test. *Hard-deleting users.* Blocked by `ON DELETE RESTRICT`, and it would orphan or cascade-delete the audit trail. *Encrypting the payload and throwing the key away (crypto-shredding).* The right answer at scale; too much machinery for one table in a proof-of-concept, and named in the document as the upgrade path.

## Decision 4: "remove the demo-password default" means *no default*, not "a different default"

**What.** The published password stops existing as a value the system supplies for itself. `compose.yaml` no longer says `:-Passw0rd!demo`; `loadConfig` no longer defaults `SEED_PASSWORD`, and **refuses to start with `SEED_ON_START=true` and no `SEED_PASSWORD`**, with a message that says what to set. The API container no longer receives `SEED_PASSWORD` at all (only the one-shot `migrate` job seeds). The web image no longer builds with the demo panel on unless asked.

**Why.** The demo is a legitimate use. What is wrong is the *default*: a thing you get by doing nothing. Anyone who wants the demo writes the password into their own `.env` (the committed `.env.example` does, and says it is demo-only), which is a deliberate act and visible in review. Anyone who deploys and forgets gets a refusal, not an open door.

**Rejected.** *A new `ALLOW_DEMO` flag.* One more switch to understand, and it protects against a person who has *explicitly* written the published password into their production `.env`; no flag stops that. *Banning the published value everywhere.* Would break the local demo (`NODE_ENV=production` is what compose always sets), the README, and the end-to-end tests. The residual risk (someone copies `.env.example` to production) is stated in the threat model, not hidden.

## What is *not* in this ticket (stated now, confirmed at the end)

- **Rewriting existing audit rows** (Decision 3): not done, asked.
- **Log and trace retention**: not controlled by this repo.
- **MFA for admins, a second approver, breached-password checks**: built and removed earlier at the owner's request (`06-security-review.md`); not reopened here.
- **Row-level security, a least-privilege database role**: still the spike in `docs/spikes/rls.md`.
- **Running the new CI jobs on GitHub**: needs a push, which was not asked for. Each tool is run locally in its container, and the workflow is checked with `actionlint`; the status in the docs says exactly that.

## What changed from the plan while building (read this before the results)

- **Subtask 2: the first image scan was red, for real.** The plan was "add the scanner and gate on CRITICAL". Run on the images as they were, the gate **failed on all three** (`api` 1 CRITICAL and 38 HIGH, `migrate` the same, `web` 1 CRITICAL and 70 HIGH). None of it was in our `package-lock.json`:
  - The CRITICAL in the Node images (`cross-spawn` 7.0.6) is **inside npm itself**, in `/usr/local/lib/node_modules/npm` of the `node:22-bookworm-slim` base. Our lockfile has 7.1.2. So are `tar`, `pacote`, `sigstore`, `brace-expansion`, `picomatch` and `ip-address`. Neither the runtime image (`node dist/server.js`) nor the migrate image (a shell script that calls the Prisma binary) ever runs npm, so the fix is to **delete npm from those two images**, not to write a CVE ignore list. 39 findings became 9 per image.
  - The CRITICAL in the web image (`brotli-libs`) and the other 70 are Alpine OS packages in `nginxinc/nginx-unprivileged:1.29-alpine`. A fresh `--pull` did not help (the upstream tag had not been rebuilt), so the Dockerfile now runs `apk upgrade` as root for one line and returns to uid 101. 71 findings became 0.
  - What remains (9 per Node image) is six Debian packages and `effect`, `deepmerge-ts`, `mysql2` from the Prisma tooling: all HIGH, so **reported, not gating**, the same policy as the npm audit step.
- **No gitleaks allow-list was needed.** I expected the placeholders in `.env.example` and the test canaries to trip it. They do not (the default rules look for key shapes and entropy, not the word "password"). One less file to maintain.
- **Two things only a real run showed.** (1) A scan of a shallow clone says "1 commit scanned, no leaks" for a repository that has a leaked token one commit back; that is why the job has `fetch-depth: 0`. (2) Trivy's default report is a wall of "0 vulnerabilities" rows (one per `package.json`); `--table-mode detailed` prints only what is wrong.

- **Subtask 3: the log was a personal-data store nobody had listed.** To write the "outside the database" table I printed one real access-log line instead of assuming one. It contains the client IP (`remoteAddress`, `x-forwarded-for`), the `user-agent`, and the **URL with its query string**, so a search for `who@example.test` is in the log in the clear. T-39 had decided to keep that (`logging.test.ts` pins it) because redacting it costs search debugging; telemetry is stricter because it leaves our network. I did not reverse a decision someone made on purpose. The document classifies it, names the owner decision, and `docs/data-classification.md` says retention for logs is the platform's and not enforced here.
- **Subtask 3: my first column parser would have missed `api_key.scopes`.** I copied the schema parser from the database-diagram test, which skips every line containing `[]` to ignore the far side of a relation. `scopes String[]` is a real column and was skipped. The classification test now tells `String[]` from `Model[]` and asserts `api_key.scopes` is listed and `app_user.grants` is not.
- **Subtask 3: the test found two mistakes in my own document** on its first run (empty "Kept" cells, and a literal `table.column` in a sentence that the test took for a column). It is a good sign that the check reads the prose the way a future editor will.
- **Subtask 3 was written red first.** The ten behaviours (no email in four kinds of audit event, the anonymiser, idempotence, the restore window, the timer) were written as tests before the code: nine failed for the reason they should (`anonymiseDeletedUsers is not a function`, an email found in a payload, a restore answering 200 instead of 409) and one was a control that passed by design. T-42 admitted its tests came after the code; this is the correction.
- **A consequence worth knowing:** while an account is deleted its email is reserved (creating another account with it is a 409). After anonymisation the email is free again, and a test pins it. That is the point of erasure, and it means a person who is deleted and re-added after 30 days is a new account with no link to the old one.
- **The restore refusal is decided by time, not by "did the job run".** If it waited for the timer, an account deleted 31 days ago could be restored (with its real email and name) any time in the six hours before the timer ran. The restore route and the anonymiser share one cutoff function.
- **`SKIP LOCKED` is not proven by a mutation.** Removing it leaves the counts the same: a second run would wait for the first, then re-check the row and find it already anonymised. What makes the job idempotent is the `NOT LIKE` filter, and that mutation is red. `SKIP LOCKED` is there so that two replicas never wait on each other or deadlock on two rows taken in different orders (T-33); I could not make that fail on demand, so the comment says what it is for and the record says it is not proven.
- **The admin screen now says 30 days** in the delete confirmation and above the deleted-users list. The API error for a late restore (`RESTORE_WINDOW_PASSED`) is shown by the existing error line, so no new UI was needed for it.

## Results (filled in as each subtask lands)

| # | Zoho subtask | What it now does | Proof |
|---|---|---|---|
| 1 | STRIDE threat model with trust boundaries | Eight boundaries, a mermaid diagram, a STRIDE table per boundary where each mitigation names a file or test; the open ones are ranked | `apps/api/test/security.docs.test.ts`; two mutations (a cited path renamed, a boundary section deleted) each red for the reason they were made |
| 2 | CI: Trivy, gitleaks, Dependabot | Three jobs in `ci.yml` (`secrets`, `images`; Dependabot is a config file); both scanners run as pinned containers; secret scan over the full history; image gate fails on a fixable CRITICAL and reports HIGH; the weekly scheduled run catches a CVE that appears with no commit | **Run locally, not on GitHub** (that needs a push). gitleaks 8.30.1: this repo, 112 commits, exit 0; a scratch clone with a token committed and removed: exit 1 (full history) and exit 0 (shallow). Trivy 0.77.0: gate exit 1 before the fixes, exit 0 on all three images after. `actionlint` exit 0 on the workflow and exit 1 on a copy with a broken `needs`. `dependabot.yml` valid against the SchemaStore schema, and a bad `interval` is rejected. The slimmed images were run: the migrate image applied all 14 migrations to a throwaway Postgres, the runtime image answered `/api/health/ready` with 200, the web image served the CSP headers as uid 101 |
| 3 | Classify personal data and set retention | `docs/data-classification.md`: a class, purpose, retention and erasure for every column, plus the audit payload event by event and everything outside the database. A deleted user is restorable for 30 days and then anonymised in place by the existing six-hourly timer. New audit events carry ids, not emails or names | `data.classification.test.ts` (3 mutations: a new column, a deleted row, a bad class, each red). `retention.test.ts`: 10 tests, 9 red before the code and green after. **10 mutations of the production code, 10 red, 0 survived, 0 not applied** (create, edit and delete audit payloads, the bootstrap payload, the window on restore, the window on the anonymiser, the idempotence filter, the name, the password hash, the timer). Existing user, audit, ops and idempotency suites still green |
