# Runbook: changing the database or the API without an outage

Read this before a pull request that changes a table, a column, a public path, or a field name in a request or response.
Everything marked **(checked)** was run on a real Postgres while writing this page; the commands are in the last section.

## The one rule

**Never change something that other code depends on in one step.** Do it in three, and make each step deployable on its own:

1. **Expand**: add the new thing *next to* the old one. Both work.
2. **Migrate**: move every caller you control to the new thing.
3. **Contract**: remove the old thing, but only after you have *seen* that nobody uses it.

It applies to a database column and to an API field alike. The client → department rename (T-32) is the worked example for an API: `docs/201/T-32-expand-and-contract.md`.

## Reversible and forward-only

Prisma has no "down" migrations. "Reversible" here means: *you can undo the change by deploying the previous code*, or by writing one more migration, **without losing information**.

| Change | Reversible? | Why |
|---|---|---|
| Add a table, an index, or a nullable column | **Yes** | Nothing reads it yet. Leave it, or drop it later. |
| Add a column `NOT NULL` **with** a default | **Yes** | Existing rows get the default. |
| Add a new API path or field next to the old one (expand) | **Yes** | Old callers never notice. Revert the commit. |
| Switch the web app to the new names (migrate) | **Yes** | Revert and redeploy the web. The API still understands both. |
| Mark the old names deprecated (header, OpenAPI flag) | **Yes** | Only a message. |
| Backfill that *copies* data into a new column | **Yes** | The original is still there. |
| **Remove** the old API names (contract) | **No, for stale clients** | A browser tab that loaded the old bundle yesterday keeps sending the old names and now gets 404/400. Reverting the API fixes it, but only after people are already affected. |
| Drop a column or a table | **No** | The data is gone. The only way back is a restore from backup. |
| Narrow a type, or rewrite values in place | **No** | You cannot reconstruct what you overwrote. |
| Rename a column or table in one step | **No** (while old code runs) | Old code is still looking for the old name. |
| Rows in the **audit log** | **Never** | A trigger refuses UPDATE and DELETE, by design. Old rows keep their old spelling forever (T-32 left the `clientId` payload key and the `USER_CLIENTS_CHANGED` type alone for this reason). |

**Rule of thumb:** if the change can only be undone by a restore, it is forward-only. Take a backup first (`./scripts/backup.sh`, see `docs/docker.md`), say so in the pull request, and do it in its own deploy.

## Deploy order for an API contract change

**API (expand) → web → wait → API (contract).**

| If you do this instead | What happens |
|---|---|
| Ship the **web** before the API that understands its new names | The new web calls `/departments` on an API that only knows `/clients`: 404 on every list. |
| Remove the old names in the **same deploy** as the web switch | A browser that loaded the old bundle (tabs stay open for days; a cached `index.html`) sends the old names to an API that no longer accepts them. |
| Remove the old names **without measuring** | You find out who still used them from the support queue. |

**Waiting** means: the web has been live longer than a session can last, **and** the evidence says nothing uses the old names. In T-32 the evidence was a `Deprecation` response header on every old-name request, plus a counter; the browser journeys recorded the header and failed if any response had it (shown to fail when the web called `/clients`). See commit `1d5b3a5`. Response *fields* cannot carry a header, so for those the compiler is the check: delete the old field from the web's types first and `tsc` lists every remaining use.

A URL is a promise to a *person*, not only to code: bookmarks outlive every bundle. The list page still reads an old `?clientId=` address and rewrites it as `?departmentId=`. That fallback is permanent on purpose.

## A migration fails halfway (checked)

Prisma applies a migration file as separate statements. **A failure does not undo the statements before it.**

Experiment: a migration with two statements, the second one `ADD COLUMN "b" TEXT NOT NULL` on a table that has a row.

| | Result |
|---|---|
| Statement 1 (`ADD COLUMN "a"`) | **Stays applied** (the column exists) |
| `_prisma_migrations` row | Present, **not finished, not rolled back** |
| `prisma migrate deploy` again | **Refuses** (a failed migration blocks all newer ones) until you resolve it |
| Same file wrapped in `BEGIN; … COMMIT;` | Nothing stays applied (column `a` does not exist), but the row is *still* marked failed |

What that means for you:

1. **Put one logical change in each migration.** Two unrelated changes in one file means a failure leaves you half-way.
2. **If a file has several statements that must succeed together, wrap it in `BEGIN; … COMMIT;`.** (Do not do that for statements that cannot run inside a transaction, such as `CREATE INDEX CONCURRENTLY`.)
3. **In this project the API does not start if the migration did not finish** (`compose.yaml`: the API `depends_on` the migrate job with `service_completed_successfully`). A failed migration means the *new* API never starts; look at the migrate job's log first.

**Recovering** (one operator, one database, no one else deploying):

1. Read the error in the migrate job's log. Find out which statements ran: look at the database, not at the file.
2. Put the database back to the state before the migration, by hand (drop what the failed file created), **or** finish the work by hand.
3. Tell Prisma what you did: `prisma migrate resolve --rolled-back <migration_name>` if you undid it (then fix the file and deploy again), or `--applied <migration_name>` if you completed it by hand.
4. Deploy again. Never edit a migration that has already run on a real database: add a new one.

## Migrations in the pipeline (T-46)

A deploy has two stages, in this order (`deploy/deploy.sh <tag> migrate`, then `rollout`): the `migrate` image **of the new tag** runs against the target database, and only if it exits 0 are the new `api`, `worker` and `web` started. If it fails the old version is untouched and keeps serving **(checked)**: a deploy of a version whose last migration is `SELECT 1/0` exited 1, left the release log unchanged and left the previous `api`, `worker` and `web` running and healthy, and the migration row was *not finished, not rolled back* exactly as in the section above. The next deploy then stops at the same place until the migration is resolved by hand as described there; the pipeline does not try to resolve it.

What makes "schema first" safe is the rule at the top of this page: the migration only adds, so the version that is running now keeps working on the new schema. A migration that breaks the old version (a dropped or renamed column it reads) must be split into expand and contract and shipped in two deploys; the pipeline cannot tell the difference. See `docs/runbook-rollback.md` for what a rollback does to the database.

## Checking a migration against data before you merge (checked)

An empty database proves little. `ALTER TABLE … ADD COLUMN … NOT NULL` succeeds on an empty table and fails on a table with one row: **(checked)** both outcomes were run, on the same statement.

`npm run migration-check -w @qb/api` (also a CI step on pull requests):

1. creates a scratch database named `qb_migcheck_<n>` (nothing else on the server is touched, and it is dropped at the end);
2. applies the **base branch's** migrations, exactly as they were;
3. loads a few rows from `apps/api/prisma/ci-fixture.sql` (plain SQL, read from the base branch when it has one, because it was written for that schema);
4. applies **this branch's** migrations on top;
5. fails if a migration fails, or if the total row count went down.

What it proved when it was written: a `NOT NULL` column **with** a default → green and the migration name is listed; the same column **without** a default → red with `column "code" of relation "department" contains null values`.

What it does **not** do: it does not check that a backfill produced the *right* data (write a test with the specific rows for that), and it only exercises the tables the fixture fills. When a migration touches a table the fixture leaves empty, add rows for that table to the fixture in the same pull request.

Run it locally against the branch you will merge into:

```sh
BASE_REF=dev npm run migration-check -w @qb/api   # needs DATABASE_URL (the server) and git history for dev
```

## Checklist for a pull request that changes a schema or a contract

- [ ] Is this *expand*, *migrate* or *contract*? Say which, in the title.
- [ ] Could the **previous** version of the code still run against the result? (Old API on the new schema; old web on the new API.)
- [ ] One logical change per migration; multi-statement migrations wrapped in a transaction.
- [ ] `npm run migration-check -w @qb/api` passes (CI runs it too).
- [ ] Forward-only (drops, narrowing, rewrites)? Backup taken, and the pull request says so.
- [ ] Contract step: what **evidence** shows nothing uses the old names, and how long did you wait?
- [ ] The pull request says how to go back, and whether that loses information.
