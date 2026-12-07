# Runbook: the new version is bad, now what

Marks: **(drilled)** = I ran it, against a local registry and a throwaway Compose project, and saw the stated result (details in `docs/201/T-46-docker-and-ci-cd.md`, Results). **(not measured)** = reasoned, not run. Nothing here has been run on GitHub or on a real host.

## 1. Decide first: go back, or fix forward

| What you see | Do | Why |
|---|---|---|
| The deploy stopped at **Migrate** | **Nothing to roll back.** Read the migrate log, fix, deploy again | The old version is untouched and still serving **(drilled)**. Prisma now marks that migration failed and refuses newer ones until it is resolved: `docs/runbook-migrations.md`, "A migration fails halfway" |
| The deploy stopped at **Roll out** (a service did not become healthy, or a worker exited) | **Roll back** (section 2) | Some containers are new and some old; going back is one command **(drilled)** |
| It deployed, then a bug showed up | **Roll back** if the previous version works on the current schema (section 3), otherwise fix forward | |
| The previous version cannot run on the current schema | **Fix forward**: a new commit, a new tag, the normal pipeline | Redeploying the old tag would put an application on a schema it does not understand |

## 2. Roll back: the same deploy, an earlier tag

1. Find the tag to go back to: the line **before** the last one in `.release-log` on the host (`<time> <12-character tag>`), or the earlier CI run's summary.
2. Actions > **Deploy** > Run workflow > `production` + that tag. A reviewer approves it as for any production deploy (section 4 says what to do if that is not possible).
3. Or on the host, in the deploy folder: `IMAGE_REPO=ghcr.io/<owner>/<repo> sh ./deploy.sh <tag>` (this is the same script the workflow runs).
4. Confirm: `docker compose ps` shows every service `healthy` or running, `curl <host>/api/health`, and `.release-log` has a new last line with the old tag.

The workflow checks out the commit **of that tag** and copies that commit's `compose.yaml` and `deploy.sh`, so a rollback runs the old version with its own compose file, not today's.

**(drilled)** After a rollout that failed (a worker that exited), `deploy.sh <earlier tag>` returned the stack to healthy and appended the earlier tag to the log, exit 0.

A rollback is **not** a `git revert`. `main` still contains the bad commit: with `AUTO_DEPLOY_STAGING` on, the next merge deploys `main`'s newest tag to staging again, and the bad tag is still in the registry and in the "Run workflow" menu. Revert (or fix) the commit on `main` the same day.

## 3. What a rollback does to the database: nothing

The database is **not** rolled back. No down-migration is ever run (`deploy.sh` has no way to, and a test fails if it gains one): a down-migration can delete rows the new version wrote.

So a rollback is safe **only while the old application works on the new schema**. That is the expand-and-contract rule (`docs/runbook-migrations.md`); this table is how to use it:

| What the migration did | Old application on the new schema | Rollback |
|---|---|---|
| Added a table, or a nullable column, or an index | Ignores it | **Safe** |
| Added a `NOT NULL` column with a default | Old inserts omit it; the default fills it | **Safe** |
| Added a `NOT NULL` column **without** a default | Old inserts fail | **Not safe** |
| Dropped or renamed a column or table the old version reads | Old queries fail | **Not safe**: fix forward |
| Narrowed a type, added a constraint the old code violates, rewrote data into a new format | Errors, or silently wrong reads | **Not safe** |

The lines in the migrations runbook's pull-request checklist ("Could the **previous** version still run against the result?") are what keep the "Not safe" rows from reaching `main` in one step.

**(drilled)** The one claim worth measuring here is "an older image runs against a newer schema". The T-45 migration (`20261204100000_job_run`, a new table) is an "added a table" case. I built the API image from the commit before it (`35f95da`, whose `_prisma_migrations` stops at `20261203100000_idempotency_key`), migrated a throwaway database to the **current** schema (`job_run` present), and ran the old image against it: `/api/health/ready` returned `{"status":"ok"}`, a seeded user signed in, `GET /api/questions` returned 200 with data, and the old API logged no error-level lines. Not covered: writes that touch the new table (the old code never does), and a schema change that is **not** additive. To repeat it (Docker needed; use a throwaway project, not your own):

```sh
# 1. The old API image, built from the commit before the job_run migration (its Dockerfile is the one of that commit):
git worktree add ../qb-before-t45 35f95da
docker build -f ../qb-before-t45/apps/api/Dockerfile --target runtime -t qb-before-t45:old ../qb-before-t45
# 2. The CURRENT schema, in a throwaway project that cannot touch yours (own ports, own volume):
API_HOST_PORT=14048 POSTGRES_HOST_PORT=15448 WEB_HOST_PORT=13048 docker compose -p qbroll up -d db migrate
# 3. The old API against it (same network, same environment the compose file gives the API; no `.env` of yours is edited):
docker run -d --name qbroll-old-api --network qbroll_default -p 127.0.0.1:14049:4000 \
  -e NODE_ENV=production -e DATABASE_URL=postgresql://<POSTGRES_USER>:<POSTGRES_PASSWORD>@db:5432/<POSTGRES_DB> \
  -e JWT_ACCESS_SECRET=<32+ characters> -e JWT_REFRESH_SECRET=<32+ characters> qb-before-t45:old
curl -s localhost:14049/api/health/ready      # expect ok; then sign in and list questions through it
# 4. Clean up only what this created:
docker rm -f qbroll-old-api; docker compose -p qbroll down -v; git worktree remove ../qb-before-t45
```

## 4. If the approver is not available

`environment: production` makes a person approve every production run, a rollback included. If an incident cannot wait, the host path in section 2, step 3 does not go through GitHub: the person with SSH access to the host runs it, and writes down why in the incident notes. That bypasses the approval on purpose, so it is for incidents only, and it is why the host's SSH access is as restricted as the approver list.

## 5. Last resort: restore from a backup

Only when the data itself is damaged (a bad backfill, a dropped table): stop `api` and `worker`, restore into a **new** database with `scripts/restore.sh` and check it before switching (`docs/docker.md`, "Backup and restore"). Everything written since the dump is lost. Taking a backup before a forward-only migration is in the pull-request checklist for this reason.

## 6. Deployment-time behaviour (deferred from T-41)

`docs/201/T-41-resilience.md` left "preStop hooks, rolling updates, readiness gates" to T-46 and T-47. What exists after T-46:

- **Readiness gate: built.** `deploy.sh` ends with `docker compose up --wait`: it returns only when every service is running and healthy, and fails if one exits. It is what catches the T-45 worker that exited after ten seconds **(drilled)**.
- **Graceful stop: built earlier.** `stop_grace_period: 15s`, longer than the API's own 10 s forced exit, so `docker stop` lets in-flight requests finish (T-41).
- **Rolling update: not built, deferred to T-47.** On one host Compose recreates the `api` container in place, so requests that arrive in those seconds fail (nginx's 5 s connect timeout turns them into 502s). Nobody measured how long. Zero downtime needs two API replicas behind something that drains one at a time, which is the hosting work in T-47 (Azure container hosting). A preStop hook is a Kubernetes concept and has no equivalent on this stack.
