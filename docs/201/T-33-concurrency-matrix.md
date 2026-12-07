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

**Why:** the usual way, `await Promise.all([a(), b()])`, does catch some missing locks (the existing two-reviewers test went red 5 runs out of 5 with the lock removed), but it cannot choose *which request wins*, so it cannot check an order-specific outcome ("edit first, then delete: the edit is saved; delete first, then edit: a 404 and no audit row"), and for pairs where one request is much faster than the other no race happens at all. With the lock held we know both were mid-transaction together, in an order we chose.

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

## What the matrix found

Each row failed before the fix and passes after it (the failing output was kept: the test names are in the commits).

| # | Pair | What was left behind | Fix |
|---|---|---|---|
| F1 | set a user's grants **vs** delete the same user | grants saved on a user deleted at that moment (3 runs out of 3). The foreign-key check on a new grant does not wait for a delete, so no lock ordered them | lock the user row first (`setUserDepartments`) |
| F2 | two admins **add** the same tag name | one `201` and one **`500`** (an unhandled unique-index error) | lock the tag category before checking names |
| F3 | two admins **rename** different tags to the same name | both `200`: two tags with one name in one list (no database constraint on the label) | same lock |
| F4 | two admins **delete** the same department | both `204`, two `CLIENT_DELETED` audit rows | lock the department row (delete, update, restore) |
| F5 | two **restores** of one question, or one user | both succeed, two audit rows | lock the row first |
| F6 | **UI:** a question is deleted in one tab, the other tab saves an edit | **nothing at all was shown.** The 404 was attached to a "department" field the edit form does not have | the form says the question no longer exists |

## Known limitations (pinned by a test, not fixed, and why)

| Limit | Why we left it |
|---|---|
| A reviewer can approve text they never saw (the author edited it just before) | The review request carries no version. Fixing it changes the API and the review screen. Pinned in `concurrency.questions.test.ts`; worth its own task. |
| An edit without `expectedUpdatedAt` is a last-write-wins | The version is optional on purpose (existing clients). The web form always sends it. The audit log holds both edits. |
| A question created in a department being deleted gets a `201`, then is hidden | It ends in a state a single admin could reach (hidden, and it returns on restore). A fix would lock the department on every question create. |
| A request from an admin who is deleted at that moment still completes | The access token lives for minutes; sessions are revoked for the next request. |
| Races over *which departments share a technology* (two deletes, remove-vs-delete) | They end in states one admin could reach alone. Reasoned, not tested. |

## How it was built (one commit per step)

| Step | What |
|---|---|
| Decisions | this document, before any test |
| Subtask 1: coverage and isolation | `test/isolation.test.ts` (READ COMMITTED, non-repeatable read, the lost update in plain SQL) and `docs/concurrency.md` (every write, its lock, its proof). Existing coverage confirmed: duplicates (`duplicates.concurrency.test.ts`), two reviewers (`review.test.ts`), refresh reuse (`auth.test.ts`), two admins demoting each other (`security.auth.test.ts`); `concurrency.test.ts` is sequential, not concurrent |
| Subtask 2: race tests | `test/race.ts`, then `concurrency.questions` / `users` / `catalogue` / `partial-failure` tests, and the fixes F1 to F5 |
| Subtask 3: deadlock | `concurrency.deadlock.test.ts` |
| Subtask 4: two tabs | `docs/two-tabs-spec.md`, `apps/web/e2e/two-tabs.spec.ts`, and fix F6 |

## Gotchas and things that went wrong (the useful part)

1. **My first assumption about ordering was wrong, and being wrong found F1.** I expected "delete first, then grants" to give a 404. It did not: Postgres's lock modes do not all conflict. A foreign-key check takes `FOR KEY SHARE`, and an `UPDATE` takes `FOR NO KEY UPDATE`; those two **do not conflict**, so after the held lock is released both proceed at once and nothing orders them. When a test with a "known order" does not behave, the interleaving is the finding.
2. **A lock that is held to pause the requests must be one the requests block on in the *fixed* and in the *broken* code.** For the technology tests, removing the lock made the requests not block there at all, so the harness timed out instead of failing an assertion. Still red, but not a clear message: the wait now gives up after 3 seconds with a message naming what it was waiting for.
3. **A mutation that removes the wrong thing passes silently.** For the user restore I first removed only the `throw`, not the lock query; the later re-read still returned a 404, so the test stayed green. Remove exactly the protection, and check the test goes red.
4. **`Promise.all` is not useless.** The first claim in the decisions ("it is luck") was too strong: the existing two-reviewers test caught the missing lock every time. What it cannot do is control the order.
5. **A test that passes on the first run proves nothing yet.** All 13 question tests passed immediately; they were worth keeping only after each lock was removed and the matching tests went red (review lock: 4 tests, edit lock: 2, delete lock: 1).
6. **Option text in a real page is not the data.** The browser journey for a deleted department failed at first because the option reads "Name only", not "Name". Read what the page shows, not what you stored.

## How to verify it yourself

```sh
npm test -w @qb/api -- concurrency isolation       # 8 files; run it a few times, it must never flake
npm run e2e -w @qb/web -- two-tabs                 # the five two-tab journeys, real API
# break a lock on purpose, e.g. remove `await lockQuestion(tx, id)` in reviewQuestion, and watch 4 tests go red
```

## Check yourself (answer these with no notes)

1. What does `READ COMMITTED` promise, and what is the *lost update*? Show it with two connections. *(`isolation.test.ts`)*
2. Why does `race()` hold a lock on a separate connection instead of just using `Promise.all`? What does it let you assert that `Promise.all` does not? *(Decision 1)*
3. For two reviewers approving at once, name three places you look besides the HTTP status. *(Decision 3)*
4. A grant update and a delete of the same user overlap, and the grants survive. Why did the lock held by the test not force an order? Which two lock modes do not conflict? *(Gotcha 1, F1)*
5. Why is a trigger that fails a *later* write better evidence of rollback than a mock that throws? *(Decision 4)*
6. What is a deadlock, what does Postgres do about it, and what single rule prevents the one in this code? *(Decision 5, `docs/concurrency.md`)*
7. How do you know the deadlock test can fail? What did we change to make it fail? *(`concurrency.deadlock.test.ts`)*
8. Why did we keep `READ COMMITTED` plus locks instead of `SERIALIZABLE`? *(Decision 6)*
9. Two admins add the same tag name at once and one gets a 500. What lock fixes it, and why is the lock on the *category* and not on the tag? *(F2, F3)*
10. Name two limitations we pinned instead of fixing, and say what fixing each would cost. *(Known limitations)*
11. In the two-tabs journey for a deleted question, the second tab used to show nothing. Why does a server test that checks for a 404 not catch that? *(F6, Decision 7)*
12. You add a new write that reads, decides, then writes. What are the four steps in "When you add a write"? *(`docs/concurrency.md`)*

**Where to look to check your answers:** 1 → `isolation.test.ts`; 2, 3, 5, 6, 8 → Decisions 1 to 6; 4 → Gotcha 1; 7 → the deadlock test header; 9 → F2, F3 and `docs/concurrency.md`; 10 → Known limitations; 11 → F6 and `docs/two-tabs-spec.md`; 12 → `docs/concurrency.md`.

