# T-34 · Authorization as one policy (the highest-risk change so far)

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 module practised:** 1.10 *Authorization models* (roles, ownership, visibility, least privilege, defence in depth).
**Branch:** `feat/T-34-authorization-policy` (cut from `dev`). **One commit per Zoho subtask**, in this order: (1) one policy + generated matrix tests → (2) wrong-department sweep on every route → (3) scoped read-only API keys → (4) Postgres row-level-security spike.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions were written *before* the code they explain. The sections after them (results, findings, gotchas) were filled in as the work finished.

## The problem in plain words

"Who may do what" is the one part of the product where a mistake is a data leak, not a bug. Today the answer is *correct* (a security review and 100+ tests say so) but it is **spread over eleven places**:

| Where | What it decides |
|---|---|
| `requireRole('AUTHOR','ADMIN')` on one route | who may create |
| `requireRole('ADMIN')` on the admin router | everything under `/admin` |
| `service.ts`, three functions | edit (admin, or the author of an own question), review (reviewer/admin, not your own, only while pending), delete (admin, or your own until approved) |
| `question.repo.ts` `visible()` | the SQL that says which rows a role may read |
| `question.repo.ts` `reviewSummary` | who has a "to review" queue |
| `createQuestion` | an ungranted department looks like a missing one |
| `departments/routes.ts`, `tags.ts` | the same grant rule, written again for the pickers |

Nobody can answer "what can a REVIEWER do?" without reading all eleven. A reviewer of a pull request cannot see that a new route forgot its check, because the check is not in one place. **The task is to make the rules one reviewable thing, without changing what they say.** That last half-sentence is the whole risk: a refactor of security rules that *widens* access looks exactly like a tidy refactor.

## Decision 1: write down what the code does today, *before* moving anything

**What:** the first commit adds `test/policy.matrix.ts` and a committed table `test/policy.matrix.expected.ts`. It is produced by calling the real HTTP API as each of 9 users (every role, with and without department grants) against every kind of question (4 authors × 4 departments incl. a *deleted* one × 3 statuses) for 5 actions (read, history, edit, delete, review), plus creating in each department, plus the lists, counters and pickers each user sees. 251 rows (about 2,000 individual answers: 9 users in each row). It is green on the **untouched** code. The refactor must leave it unchanged.

**Why:** "I moved the rules and the tests still pass" proves nothing if the tests were written from the new rules. The table is the *old behaviour, frozen*. Any cell that changes shows up as a red test and, in a pull request, as a diff of one line that says "REVIEWER can now edit".

**How the table is used:** the *cases* come from lists of roles, states and actions; the *expected answer* is never computed from the policy. If it were, editing a policy cell would change the code and the test together and nothing would fail. A new role or state makes new cases that have no entry, and the test fails on those until a person writes the expectation down.

**Rejected:** generating expected values from the policy ("generated tests" in the naïve sense: circular); a handful of hand-picked examples (the bug is always in the combination you did not pick).

## Decision 2: one module, three outcomes, a fixed order

**What:** `src/policy/` holds every rule as data plus small pure functions. A decision has **three** outcomes, not two:

| Outcome | HTTP | Meaning |
|---|---|---|
| allow | 2xx | go ahead |
| forbidden | 403 | you can see it, you may not do this to it |
| hidden | 404 | you cannot see it; we do not admit it exists |

**The order is part of the contract:** *visible?* (hidden) → *role* (forbidden) → *state* (a 409 such as "already reviewed"). Reversing the first two turns every forbidden-for-a-stranger into a 403 on a row they should not know exists. That is an existence oracle.

**Facts are read inside the transaction, after the row lock** (T-33). A rule such as "an author edits their own question until approved" depends on the author and the status *now*. Evaluating it in middleware before the service would decide on a stale copy, and re-opens the races T-33 closed. So middleware only does what needs no row: authentication and a **role-only** gate; the policy is *called* by the service with the facts it just read.

**Rejected:** a policy engine (CASL, Casbin, OPA): a dependency and a second language for six actions; an `authorize(req)` middleware that loads the row (the stale-fact race above).

## Decision 3: the SQL visibility rule is built from the same table

`visible()` in `question.repo.ts` is SQL, so a JavaScript decision function alone is not "one policy". Two options: build the predicate from the same table, or keep both and prove they agree. We do the first (the statuses a role may read and whether grants apply are data in the policy; `visible()` reads them), **and** the second (a test asserts that for the whole role × state cross product, the SQL list and the one-row read agree).

## Decision 4: a guard that makes the policy the only place

The existing architecture-guard test already says "only `question.repo.ts` touches the question tables" (ADR-005). We add: **no `.role ===`, `.role !==` or `requireRole(` outside `src/policy/`** (and the auth middleware that implements the gate). That is what turns "we moved the rules" into "the rules cannot drift back": a developer who writes `if (user.role === 'ADMIN')` in a new service gets a red test that says where to put it.

## Decision 5: every route declares an access class (subtask 2)

**What:** each entry in the route manifest gets one of: `public`, `session` (any signed-in user), `department` (resource is scoped to a department), `owner`, `admin`. A test fails if a route has no class, so **a new route cannot ship undeclared**. The wrong-department sweep then runs over every route whose class is `department`.

**What it asserts, besides the status:** the wrong-department response is **byte-identical** to the nonexistent-id response (same status, same body), and for writes **nothing changed** (the row, the audit log, the notifications). A 404 that still wrote an audit row is a leak.

**Beyond `/:id`:** the leaks that are not in a path: `?departmentId=` on the list, `POST` with an ungranted `departmentId`, `/history`, the counts in `/summary`, and the technology and tag pickers.

## Decision 6: API keys are default-deny (subtask 3)

**What:** a key is `qbk_<random>`. We store **only a SHA-256 of it** (shown once, never again), a prefix for humans, the owner, scopes, `expiresAt`, `revokedAt`, `lastUsedAt`. A key may do **only** what the policy lists for keys (read questions, list departments and tags). Everything else, including `/auth/*` and *minting a key*, is refused. The list is an allowlist in the policy, so a new route is closed to keys until someone opens it.

**Why SHA-256 and not Argon2:** Argon2 is slow on purpose, because a *password* is guessable. A key is 256 random bits: there is nothing to guess, so a fast hash is correct, and a slow one on every API call would be a denial-of-service lever.

**Effective permission = the key's scope ∩ the owner's live role, grants and `active`.** Nothing about the owner is cached on the key: demote the owner, remove a grant, deactivate them, or revoke the key, and the next request is already different. Each of those four is a test.

**Audit:** create and revoke are written in the **same transaction** as the change (T-33's rule). *Use* is recorded as a throttled `lastUsedAt`, not an audit row per read (an audit row per GET would make the audit log a request log).

**Rejected:** a JWT as the key (cannot be revoked without a list, and then it is a database lookup anyway); long-lived cookies (CSRF surface); per-key department lists in this ticket (an owner's grants already narrow it; add when someone needs a key narrower than its owner).

## Decision 7: the row-level-security spike is an experiment, not a change (subtask 4)

**What:** on a **scratch database only**, turn on Postgres RLS for `question` and answer four questions with numbers: (1) does it enforce anything for *our* database role (a superuser or the table owner **bypasses** RLS, so check, and show the bypass first); (2) how does a per-request identity reach the database through a connection pool (a **transaction-local** `set_config(..., true)`, proved with two users interleaved on a one-connection pool); (3) what does it cost (`EXPLAIN (ANALYZE, BUFFERS)` at 10k rows, plus the extra round trip, in the style of `docs/perf.md`); (4) what would we have to change.

**Output:** a dated addendum to ADR-005 and a consistent `docs/verification.md` R-05. No schema change ships in this ticket.

## What is *not* in this ticket (known limits)

- A key UI (a page to create and revoke keys). The API and the audit are built; a page is a separate, smaller ticket.
- Per-key department narrowing.
- The review-approval gap from T-33 (an approval can land on text the reviewer never saw). That is an authorization-adjacent *freshness* problem and stays its own task.

## Results

### Subtask 1: one policy (commits `daa7819`, `b971434`)

| What | Number |
|---|---|
| Rows in the frozen table (`policy.matrix.expected.ts`) | 251 (215 question rows, 36 for lists, counters and pickers) |
| Eleven scattered rule sites moved into `src/policy/index.ts` | 11 (every one listed in "The problem") |
| Did the frozen table change when the rules moved? | **No.** 766 API tests green, the table untouched |
| Ways the enforcement was broken on purpose, each turning a test red | 7 of 7 (skip `enforce(canEdit)`, `canReview`, `canDelete`; edit a policy cell twice; add `actor.role` outside the policy; let the generated page go stale) |
| Role checks left outside `src/policy` | 0 (a guard test fails if one appears; it was shown to bite) |

`docs/permissions.md` is **generated by calling the policy functions**, and a test fails when it is stale. Open it: it is the answer to "what can a REVIEWER do?" in one page, and in a pull request a changed rule is a changed line in it.

What reading it taught us: the *delete* table says a `USER` may delete "own pending". That looks like a hole and is not: a `USER` cannot see a pending question (visibility comes first), so the cell is unreachable and the real answer is 404. The page says "on a question you can already see" at the top for exactly this reason. A table of rules is only half the story; the *order* is the other half.

### Subtask 2: every route declares who may reach it (commit `01d7c4d`)

`src/policy/routes.ts` lists all 52 routes (now 55 with the key routes) with one of six access classes. Two tests keep it honest: the declarations and the route manifest list *exactly* the same routes, and "admin" is declared for exactly the routes under `/api/admin`.

The wrong-department sweep runs over the `department-item` class (five routes), for 7 wrong-department users, 3 statuses, plus a deleted question and a question in a deleted department for everyone including the admin. For every one: **status, body, content type and content length are identical to "no such question"**, and the row, the audit log and the notifications are unchanged. Beyond `/:id`: `?departmentId=`, create in an ungranted department, the counters, the pickers, the history.

Six deliberate leaks, all caught: history answering 403 instead of 404; create ignoring grants; a role seeing every department; a route with no declaration; the picker showing everything; a write *outside* the transaction before the visibility check.

**A mutation that was not a leak** (gotcha 4): a write placed *inside* the transaction before the visibility check was **not** caught, and rightly: the 404 rolls the transaction back and the write disappears. The leak only exists when the write happens outside the transaction. The transaction is the protection; the test had been aimed at the wrong thing.

### Subtask 3: API keys (commit `b9930cf`)

| What | Number |
|---|---|
| Endpoints a key may call | 5, all `GET` (questions list, one question, its history, departments, tags) |
| Routes called with an all-scope key in the sweep | every non-public route in the manifest (about 45): listed ones work, all others 403 |
| Key tests | 25 |
| Ways it was broken on purpose and caught | 12 of 13 (see gotcha 6 for the one that hung) |
| Migrations | 2, both additive, run on populated data by `npm run migration-check` ("applied on top of the data: …_audit_api_key_types, …_api_key") |
| Schema vs migrations (`prisma migrate diff`) | "No difference detected" |

**The sweep found a hole in the allowlist.** `GET /api/questions/:id` was written as a pattern whose `:id` matched any text, so `GET /api/questions/summary` matched it, and a key could read the review counters (a personal workflow screen, not something a script needs). Express picks `/summary` first, so the route that ran was the right one; the *allowlist* only looks at the shape of the path. The fix is that `:id` matches a UUID and nothing looser. The general rule: an allowlist must be at least as strict as the router's own resolution, or two routes that share a prefix share a permission.

**Revoked, expired, deactivated and unknown keys all answer with the same 401 body.** A test compares them byte for byte: nothing tells an attacker which of those a stolen token is.

**A key dies with its owner's sessions.** Deactivating, deleting or resetting the password of a user revokes their keys, and audits each one. This is *in addition to* the live check (the key re-reads its owner on every call), not instead of it: the live check alone would let an old key come back to life when an admin re-activates an account. A test switches the account back on and the old keys stay dead.

### Subtask 4: row-level security spike (full write-up: `docs/spikes/rls.md`)

**Verdict: stays deferred.** On a scratch database at 10,000 rows:

| Question | Answer |
|---|---|
| Does RLS enforce anything for the role we connect as today? | **No.** A superuser and a table owner bypass it: 10,000 rows seen with RLS on. It needs a second, ordinary role (1,960 rows seen as a plain USER). |
| Same answer as our rule? | Yes: 150 users, **0 mismatches**, but only because the policy was written again in SQL and compared. |
| Identity through a pool | Transaction-local `set_config(..., true)` is safe; the session-level form leaked an admin's identity (9,800 rows) into the next request on the same connection. With no identity set, the policy returns **0** rows (it needed an explicit line to do so). |
| Cost | Keyword search 10 to 50 times slower (USER 1.1 ms to 55 ms): the plan changes from the full-text index to a **sequential scan** of all 10,000 rows. List page about 2.5 ms to about 7 ms. Identity per request: 0.45 ms to 1.36 ms for a bare query (four round trips instead of one). |
| Writes | A missing `UPDATE` policy matched **0 rows with no error**. |

No schema change ships; ADR-005 got a dated addendum and `docs/verification.md` R-05 says "spiked, deliberately deferred".

**A claim the first run refuted.** The script said a request with no identity "fails closed". The first run showed 1,958 rows: the policy had quietly turned "no identity" into "a user with no grants". It needed `nullif(current_setting('app.role', true), '') IS NOT NULL` to be truly closed. Written down because the same sentence, unchecked, is how a real deployment ends up with an open default.

## Gotchas (each one cost time; each one is now a test or a written rule)

1. **A test harness has bugs too.** The first run of the matrix said `409 DUPLICATE_SUSPECTED` for half the "edit" rows. The duplicate check compares trigram similarity, so "edited … authorA" and "edited … authorB" were near-duplicates of each other. The edit text is now random per case. Lesson: before trusting a table, read the cells that look odd.
2. **Counting in a database the previous step already wrote to.** The "summary" counters said 256 pending, because the writes of the first half of the matrix were still there. The lists are counted after a reset.
3. **`prettier --write` from the wrong directory ignores the repo's ignore file** and reformatted the generated matrix into 470 lines. Run it from the repository root; `git diff --stat` on a generated file is a quick alarm.
4. **A test that cannot fail is not a test.** See subtask 2: the first "write before the check" mutation passed because the transaction rolled it back. Always ask what the protection *is* before breaking it.
5. **`:id` matched `summary`** (above).
6. **A mutation that hangs is not a red test.** Writing the key's audit row through the connection pool *inside* the transaction (instead of the transaction's own connection) deadlocked: the second connection waited on the user-row lock the first one held, forever. The suite would have timed out rather than failed cleanly, so it counts as "caught" only in a loose sense. What does prove "the audit row is part of the change" is the fault-injection test: a trigger makes the audit insert fail, and afterwards there is no key row, then the same request succeeds once the fault is gone.
7. **The in-app database diagram has its own test against `schema.prisma`**, and it went red when `api_key` was added. Adding a table means the diagram too; the test is why nobody has to remember.

## Check yourself (answer these with no notes)

1. Why is the permission table frozen *before* the rules were moved, and why must its expected values never come from the policy?
2. A `USER` is the author of a pending question. What does `DELETE` return, and which of the three outcomes decides it? Why is the policy table's "allow" for that cell not a hole?
3. Why does the policy get its facts (author, status) from inside the transaction after the row lock, instead of a middleware that loads the row first?
4. The key allowlist said `GET /api/questions/:id` and a key could read `/api/questions/summary`. Express runs the right handler, so how did the key get through, and what is the general rule?
5. Why is a SHA-256 enough to store an API key when a password needs Argon2?
6. A key's owner is demoted, then deactivated, then re-activated. What can the key do at each point, and why does revoking the keys on deactivation matter if the live check already denies them?
7. Row-level security gave the same answer as our rule for all 150 users. Give three reasons it still stays off.
8. A mutation (a write placed before the visibility check, inside the transaction) was *not* caught. Was the test wrong or the mutation? What is the real protection?
