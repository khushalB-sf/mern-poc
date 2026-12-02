# T-33 · Concurrency matrix: prove what a race or a half-failed write leaves behind

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 module practised:** 1.8 *Transactions and concurrency* (isolation levels, row locks, lost updates, deadlocks, partial failure).
**Branch:** `feat/T-33-concurrency-matrix` (cut from `dev`). **One commit per Zoho subtask**, in this order: decisions → isolation and coverage audit → race tests → deadlock test → "two browser tabs" spec.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions below were written *before* the tests they explain. The sections after them (results, findings, gotchas) were filled in as the work finished.

## The problem in plain words

A web request is not alone. Two reviewers click *Approve* on the same question in the same second. An author saves an edit while an admin deletes the question. Two admins delete each other. Each request is correct *by itself*; the question is what the **database is left holding** when they overlap, or when one of them dies halfway.

We already had two kinds of protection and almost no proof:

- **A stale-edit check** (`expectedUpdatedAt`, 409 `EDIT_CONFLICT`) and a **duplicate-text lock**. The existing `concurrency.test.ts` is not actually concurrent: it saves, *then* saves with the old version. That proves the 409 exists; it does not prove two simultaneous saves cannot both win.
- **Row locks** in the services (`SELECT … FOR UPDATE` on the question; on the active admins) written by someone who clearly thought about races, but with no test that fails if the lock is removed.

The 201 rule for this module is: **prove what a partial failure or a race leaves behind.** Proof means a test that *fails when the protection is removed*.

## Decision 1: control the interleaving; do not hope for it

**What:** the race tests use a small helper (`test/race.ts`) that puts the two requests inside their transactions *at the same time* in a *known order*:

1. a separate connection takes the lock both requests need, and holds it;
2. request A starts, and we **see** (in `pg_stat_activity`) that it is waiting for that lock;
3. request B starts, and we see it waiting too;
4. we release the lock, and Postgres lets them through one at a time, A first.

Run the pair again with A and B swapped, and both orders are covered.

**Why:** the usual way, `await Promise.all([a(), b()])`, mostly works, but then *which request wins* is luck and the tests are flaky or, worse, pass because one request simply finished before the other started (no race happened at all). With the lock held we know both were mid-transaction together, so a missing lock shows up every time, not one run in fifty.

**Rejected:** `Promise.all` alone (luck); `setTimeout` pauses (slow, and still luck); mocking the database (it would test the mock, not Postgres's real locking).

## Decision 2: assert invariants, in both orders, not exact status codes

**What:** for each pair we state what must be true *whichever request wins*: "exactly one approval is recorded", "the question is deleted and nothing was edited after it", "at least one active admin remains". Then each order is also checked for its specific outcome.

**Why:** a race has more than one correct ending. A test that only accepts one of them breaks when the order changes; a test that accepts anything proves nothing. The invariant is the promise the product makes.

## Decision 3: what "left behind" means: rows, audit and notifications

For every case we look at **three places**, not only the HTTP status: the row itself (status, text, deleted flag, grants), the **audit log** (an action that was refused must not appear; an action that succeeded must appear exactly once), and **notifications** (one per decision, never two). A response of `200` with a duplicate audit row is a bug the status code hides.

## Decision 4: partial failure is injected in the database, not faked in code

**What:** to prove a half-failed write leaves nothing behind, we make the *second* write inside the transaction fail for real: a temporary database trigger raises an error when a specific audit or notification row is inserted. Then we compare the rows before and after.

**Why:** a transaction either commits or rolls back whole. That is a property of Postgres plus our use of `$transaction`; a mock cannot prove it. The existing test did this once, for creating a question; the matrix does it for every write that touches more than one row.

**Rejected:** killing the process (slow, flaky); mocking the repository to throw (proves our mock).

## Decision 5: the deadlock test shows the hazard first

**What:** two parts. (1) With plain SQL, two transactions lock the same two rows in *opposite* orders, and Postgres kills one with error `40P01`: this shows the failure is real and what it looks like. (2) A stampede of concurrent admin changes, each of which locks *all* active admins, must finish with no `40P01` and no `500`, because the code locks them `ORDER BY id`. The second part is **mutation-checked**: lock them in a different order per connection and the test must go red.

**Why:** a deadlock is the one concurrency bug that does not corrupt data; it just kills a request, so it is easy to dismiss. The rule that prevents it ("always take locks in the same order") is invisible in the code, so it needs a test that fails when someone breaks it.

## Decision 6: stay on READ COMMITTED with explicit locks

**What:** every write uses Postgres's default isolation level, `READ COMMITTED`, and takes explicit locks (`FOR UPDATE`, an advisory lock for duplicate text) exactly where a read-then-write could be raced. We document, per write, which lock protects it.

**Why:** at `READ COMMITTED` a statement sees whatever has been committed *when it starts*, so two transactions that both read "status = PENDING" and then both write can both succeed. That is the **lost update**, and it is what the locks are for. The alternative, `SERIALIZABLE`, makes Postgres detect such conflicts for you, but then **every** write needs a retry loop for `40001` errors; one forgotten retry is a random 500. For a handful of well-understood hot spots, a lock that names the thing being protected is simpler to read and to test.

**Rejected:** `SERIALIZABLE` everywhere (retry loops); optimistic checks only (they catch the stale *form*, but a reviewer clicking twice sends no version at all).

## Decision 7: the "two browser tabs" spec describes what a person sees

The server tests prove the data is safe. A person does not read audit rows: they see a message. The spec lists each two-tab scenario with *what the second tab shows*, and the scenarios the UI already handles are implemented as Playwright journeys (two pages, one real API).

*(Results, findings, how it was built and the check-yourself questions follow below as the work is finished.)*
