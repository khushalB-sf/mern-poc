# Concurrency: isolation level and locks, per write

What this page is for: before you add or change a write, find the row for it, see **what protects it** and **which test proves it**. If your write reads something, decides, then writes, it needs a row here.

Everything marked **(checked)** was run against a real Postgres; the test names are in the last column.

## The isolation level (checked)

Every write is a Prisma `$transaction`, and **every transaction runs at `READ COMMITTED`**, Postgres's default: `test/isolation.test.ts` asks the database (`SHOW transaction_isolation`) from inside one.

What that level promises, and what it does not:

| | At `READ COMMITTED` |
|---|---|
| Can you read data that another transaction has not committed? | **No** (no dirty reads). |
| Does a transaction see what others commit *between its own statements*? | **Yes** (a non-repeatable read). Checked. |
| Can two transactions both read `status = PENDING`, then both write, and both succeed? | **Yes**: the **lost update**. Checked with two plain connections: the second silently overwrote the first. |

So a read-then-write that must not be raced **needs an explicit lock**. We did not choose `SERIALIZABLE` (Postgres would then detect these conflicts itself) because every write would then need a retry loop for `40001` errors, and one forgotten retry is a random 500. See Decision 6 in `docs/201/T-33-concurrency-matrix.md`.

## The locks we use

| Lock | What it serialises | Taken by |
|---|---|---|
| `SELECT … FROM question WHERE id = … FOR UPDATE` (`lockQuestion`) | everything that reads a question's state and then writes it | edit, review, delete, restore |
| `pg_advisory_xact_lock(hash(normalised text))` (`lockQuestionText`) | the duplicate check: two people saving the same wording | create, edit that changes the text |
| `SELECT … FROM app_user WHERE role = 'ADMIN' AND active … ORDER BY id FOR UPDATE` | the "at least one admin remains" count | demote / deactivate / delete an active admin |
| `… FROM app_user WHERE id = … FOR UPDATE` | one user's row against grants, deletion and restore | set grants, restore user |
| `… FROM department WHERE id = … FOR UPDATE` (`lockDepartment`) | one department against rename, delete and restore | update, delete, restore department |
| `… FROM tag_category WHERE id = … FOR UPDATE` (`lockCategory`) | name changes inside one list ("does this name exist?" then write) | add tag, rename tag, add technology, rename technology |
| a unique index | "this value is used once" | user email, department name, tag value |
| an atomic conditional update (`updateMany … WHERE used_at IS NULL`) | claiming a refresh token | refresh |

**The one rule that prevents deadlocks:** when a transaction takes more than one lock, it takes them **in the same order as every other transaction**. Today only one place takes several row locks at once (all active admins, `ORDER BY id`); everything else takes a single lock and then plain writes. Checked by `test/concurrency.deadlock.test.ts`, which goes red when the order is broken.

## Per write: protection and proof

`✓` = the race is tested in both orders (`test/race.ts`), the lock was removed to see the test fail. *Reasoned* = analysed, not tested.

### Questions

| Write | Protected by | What overlapping requests leave behind | Proof |
|---|---|---|---|
| Create | advisory lock on the text | two identical submissions: one saved, one `409 DUPLICATE_SUSPECTED` | ✓ `duplicates.concurrency.test.ts` |
| Create in a department being deleted | *none* (accepted) | both succeed; the question is hidden with its department and returns when it is restored | ✓ `concurrency.catalogue.test.ts` |
| Edit vs edit (same version sent) | row lock + `expectedUpdatedAt` | first saves, second `409 EDIT_CONFLICT`, one audit row | ✓ `concurrency.questions.test.ts` |
| Edit vs edit (no version sent) | row lock only | **last save wins** (a lost update, by design: the version is optional); the log holds both | ✓ pinned, so nobody is surprised |
| Review vs review | row lock + `NOT_PENDING` check | one decision, one notification, one audit row | ✓ |
| Review vs edit | row lock | either order is consistent; edit-after-approval returns it to `PENDING`. **Known limitation:** an approval lands on whatever text is current, even text the reviewer never saw (the review request carries no version) | ✓ |
| Edit vs delete, review vs delete, delete vs delete | row lock | the second sees the first: edit/review of a deleted question is a 404 and writes nothing; two deletes are one delete | ✓ |
| Restore vs restore | row lock | one restore, one 404, one audit row | ✓ (fixed in T-33) |

### Users

| Write | Protected by | What overlapping requests leave behind | Proof |
|---|---|---|---|
| Delete / demote / deactivate an admin | lock on all active admins, in id order | never fewer than one active admin; the loser gets `409 LAST_ADMIN` | ✓ |
| Set grants vs delete the same user | user row lock | no grant is left on a deleted user | ✓ (fixed in T-33) |
| Request from an admin deleted at that moment | none (accepted) | it completes; the next request is refused (sessions are revoked) | ✓ pinned |
| Create the same email twice | unique index | one account, one `409 EMAIL_EXISTS` | ✓ |
| Restore vs restore | user row lock | one restore, one 404 | ✓ (fixed in T-33) |

### Departments, tags and technologies

| Write | Protected by | What overlapping requests leave behind | Proof |
|---|---|---|---|
| Update / delete / restore a department | department row lock | two deletes are one delete and one 404; a rename after a delete is a 404 | ✓ (fixed in T-33) |
| Add / rename a tag | category lock | never two tags with one name; the loser gets `409 TAG_EXISTS` (it used to be a 500 on add and a duplicate on rename) | ✓ (fixed in T-33) |
| Add / rename a technology | category lock (+ unique index) | one technology per name | ✓ |
| Deleting departments, or removing a technology, while others change which departments share it | none | the result is a state one admin could have reached alone (for example a technology left active with no department using it, which "Other" lists) | *Reasoned*, not tested |

### API keys

| Write | Protected by | What overlapping requests leave behind | Proof |
|---|---|---|---|
| Make a key (the cap of 10 active) | the owner's `app_user` row lock, then count | five simultaneous requests at nine keys: exactly one `201`, four `409 TOO_MANY_KEYS` | ✓ `apikeys.test.ts` (mutation-checked: without the lock the cap is exceeded) |
| Revoke a key, several at once | an atomic conditional update (`WHERE revoked_at IS NULL`), the audit row only if it changed a row | one revocation, one audit row, every caller `204` | ✓ |
| Deactivate / delete / reset the owner while a key is in use | none needed: the key's permission is read from the owner's row on every call | the next call is a `401`; the keys are also revoked and audited in the same transaction | ✓ |

### Authentication

| Write | Protected by | Result | Proof |
|---|---|---|---|
| Refresh with the same token twice | atomic claim | one succeeds, the other is a 401 and the family is revoked | ✓ `auth.test.ts` |

## Partial failure (checked)

A transaction rolls back whole. `test/concurrency.partial-failure.test.ts` makes a *later* write inside nine multi-row writes fail for real (a database trigger raises an error on a specific audit or notification row) and compares every table before and after: nothing remains, and the same request then succeeds. It was shown to go red when one write was moved outside its transaction.

## When you add a write

1. Does it **read, decide, then write**? If yes, what stops two of them overlapping? Add a row above.
2. Prefer the **lock that names the thing**: the row, the list, the text. Avoid a global lock.
3. More than one lock? Same order everywhere.
4. Write the test with `race()` (both orders), remove the lock, and watch it fail. A concurrency test that has never failed has not been shown to test anything.
