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

**What:** the first commit adds `test/policy.matrix.ts` and a committed table `test/policy.matrix.expected.ts`. It is produced by calling the real HTTP API as each of 9 users (every role, with and without department grants) against every kind of question (4 authors × 4 departments incl. a *deleted* one × 3 statuses) for 5 actions (read, history, edit, delete, review), plus creating in each department, plus the lists, counters and pickers each user sees. About 270 rows. It is green on the **untouched** code. The refactor must leave it unchanged.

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

## Results, findings and gotchas

*(filled in as the work finished: see the sections below)*
