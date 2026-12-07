# Docker: commands and behaviour

Setup once: `cp .env.example .env` (the defaults work locally). macOS-compatible; all commands run from the repo root.
Marks: ✅ = I ran it in this project and saw the stated result; 📝 = standard Compose behaviour, not yet exercised here.

| # | Need | Command | Expect | Data |
|---|---|---|---|---|
| 1 | Is Docker up? | `docker --version && docker info --format '{{.ServerVersion}}' && docker compose version` ✅ | Versions print. "Cannot connect to the Docker daemon" → start Docker Desktop (`open -a Docker`). | n/a |
| 2 | Build images | `docker compose build` ✅ | `interview-qb-api Built`. First build is slow, later ones use the layer cache. | keeps |
| 3 | Start everything (foreground) | `docker compose up` 📝 | Logs from all services; Ctrl-C stops them. | keeps |
| 4 | Start detached | `docker compose up -d` ✅ | Containers start in the background; `api` waits until `db` is healthy. | keeps |
| 5 | What is running? | `docker compose ps` ✅ | `db`, `api` and `web` show `(healthy)` (`web` waits for `api`). `migrate` is a one-shot job: it shows as exited (0) once it has finished, and `api` starts only after that. | keeps |
| 6 | Logs | `docker compose logs -f api` (omit `-f` to just print) ✅ | JSON log lines; migrations output at the top. Ctrl-C leaves containers running. | keeps |
| 7 | Reach the services | API: `curl -i localhost:4000/api/health` ✅ → `200 {"status":"ok"}`. API docs (Swagger UI): `http://localhost:4000/api/docs` ✅, raw spec `/api/openapi.json`. Web UI: `http://localhost:3000` ✅ (nginx serves the UI and proxies `/api` to the API). | | keeps |
| 8 | DB ready? | `docker compose exec db pg_isready -U qb -d qb` 📝 and `docker compose exec db psql -U qb -d qb -c '\dt'` ✅ | `accepting connections`; table list. | keeps |
| 9 | Migrations / seed / first admin | The `migrate` service runs before `api` on every `up` (idempotent): `prisma migrate deploy`, then the demo seed when `SEED_ON_START=true` and the DB is empty, then the first admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD` when there is no active admin. Run it again by hand: `docker compose run --rm migrate` ✅. Output: `docker compose logs migrate` ✅. The `api` image has no Prisma CLI. | "All migrations have been successfully applied." / `bootstrap: admin created` or `skipped` | keeps |
| 10 | Stop | `docker compose stop` 📝 | Containers stop; they and the volume remain. | keeps |
| 11 | Restart one service | `docker compose restart api` 📝 | Brief unavailability. Migrations are not re-run by a restart (run `docker compose run --rm migrate`, or `up -d`, for that). | keeps |
| 12 | Rebuild after code/config change | `docker compose up -d --build api` ✅ | Rebuilds `api` and recreates only that container. Changing `.env` needs `docker compose up -d` to recreate. | keeps |
| 13 | Remove containers | `docker compose down` 📝 | Containers and network removed. **Volume kept**, so data survives. | keeps |
| 14 | **Full database reset** | `docker compose down -v` ✅ | Containers, network **and the `pgdata` volume are deleted. All data is lost.** Next `up` re-migrates and re-seeds. | **DESTROYS** |

## Ports

| Service | Host port | Why |
|---|---|---|
| web | 3000 | the one URL users need (`WEB_HOST_PORT`; nginx listens on 8080 inside the container) |
| api | 4000 | curl and tests (`API_HOST_PORT`); bound to 127.0.0.1 only |
| db | 5436 | `POSTGRES_HOST_PORT`; bound to 127.0.0.1 only; 5432-5435 were already used by other local Postgres containers on the dev machine |

**Port already allocated** (`Bind for 0.0.0.0:5436 failed`): find the holder with `docker ps --format '{{.Names}}\t{{.Ports}}'` or `lsof -nP -iTCP:5436 -sTCP:LISTEN`, then either stop it or set another `POSTGRES_HOST_PORT` / `API_HOST_PORT` in `.env` and `docker compose up -d`. Only the host side changes; containers always talk on 5432/4000.

## Service-to-service networking

Inside the Compose network services reach each other by **service name**: the API's `DATABASE_URL` host is `db:5432`, not `localhost` (inside a container `localhost` is the container itself). `compose.yaml` builds that URL itself. The `DATABASE_URL` in `.env` (`localhost:5436`) is only for running the API on your Mac with `npm run dev`.

## Troubleshooting seen in this project

- `input/output error` during build, db `unhealthy`: the Mac's disk was full. Free space, `open -a Docker`, then `docker compose up -d`. Data in the volume survived.
- Prisma warns about `libssl`: the runtime image installs `openssl` (fixed in the Dockerfile).
- Verified on 2026-10-14: a second Compose project (`-p qbfresh`, other ports, own volume) started from empty, applied the migration and reached `healthy`; then `down -v` removed only that project's volume.

## Operations

Marks as above. Verified on 2026-11-19 in a throwaway Compose project (`-p qbtest`, own ports and volume, torn down afterwards): the image builds, `migrate` applies all migrations and creates the first admin, `api` becomes healthy only after that, `/api/health/ready` answers, login works, `/api/metrics` is 401 without the token and serves metrics with it, `/api/docs` is 404 by default, and the runtime image has no `prisma` CLI.

**Demo data vs a real first admin.** For a demo: `SEED_ON_START=true` **and** `SEED_PASSWORD=<something>` (users share it; `.env.example` writes the demo value down), and set `VITE_SHOW_DEMO_ACCOUNTS=true` to show the accounts on the login page. There is no default password anywhere (T-43): `SEED_ON_START=true` with no `SEED_PASSWORD` makes the `migrate` job exit 1, so the API does not start, and the message says what to set. Only `migrate` is given `SEED_PASSWORD`; the API container never has it. For anything shared: leave both off and set `ADMIN_EMAIL` and `ADMIN_PASSWORD` (12+ characters). The default for `VITE_SHOW_DEMO_ACCOUNTS` is `false` in Compose and in the web Dockerfile.

**TLS.** `docker compose --profile tls up -d` starts Caddy in front of the web container (`deploy/Caddyfile`). Set `SITE_ADDRESS` to the public hostname (Caddy then gets and renews a Let's Encrypt certificate itself; ports 80 and 443 must be reachable), `ALLOWED_ORIGINS=https://<hostname>`, `COOKIE_SECURE=true` and `TRUST_PROXY=2` (Caddy then nginx, both before the API). Caddy adds `Strict-Transport-Security`. ✅ with `SITE_ADDRESS=localhost` (Caddy's own certificate): HTTPS answers over HTTP/2 with the HSTS header and the API is reachable through it. 📝 Not exercised: a real hostname and Let's Encrypt; the rate-limit key seen by the API behind Caddy with `TRUST_PROXY=2`.

**Backup and restore.** `./scripts/backup.sh [file]` writes a compressed `pg_dump` (custom format). `./scripts/restore.sh file [dbname]` restores into a **new** database (default `<POSTGRES_DB>_restore`) so it can be checked first. ✅ A dump restored into a second database had the same rows. 📝 Not exercised: replacing the live database (stop `api`, drop and recreate the database, restore into that name, start `api`), and scheduling. Copy dumps off the machine: a backup on the same disk is not a backup.

**The worker (T-45).** The housekeeping jobs (purge expired tokens, purge expired idempotency keys, anonymise users deleted over 30 days ago) run in the `worker` service, **not** in the API: the same image, started with `node dist/worker.js` (`entrypoint:` in compose, because `command:` would only append to the image's fixed `ENTRYPOINT`). It serves no HTTP and publishes no port. More than one is safe (`docker compose up -d --scale worker=2`): each job takes a Postgres advisory lock and reads `job_run`, so two workers run a job once between them. Each attempt leaves a row in `job_run`, and the API's `/api/metrics` reports `job_last_success_timestamp_seconds`; the alert rule is `deploy/alerts/jobs.rules.yml` (docs/observability.md section 5). **Running the API alone (`npm run dev`) no longer runs the jobs**: start `npm run dev:worker -w @qb/api` beside it.

**Notification queue (optional).** With `REDIS_URL` set, approving or rejecting a question adds a job to a BullMQ queue after the review has committed, and the worker writes the notification row; a delivery that fails five times (1 s, 2 s, 4 s, 8 s apart) is copied to a dead-letter queue and counted in `notification_dead_letter_jobs`. Without `REDIS_URL` the row is inserted inside the review's transaction, as before. If Redis is unreachable at the moment of a review, the API inserts the row directly and logs `notification queue unavailable`. `docker compose --profile queue up -d` starts a Redis for this (`REDIS_URL=redis://redis:6379` in `.env`; no published port, no persistence). The one thing the queue gives up: the decision and its notification no longer commit together, so a crash in the instant between the commit and the enqueue loses the notification (the author still sees the status on the question). Nothing replays the dead-letter queue by itself; see `docs/201/T-45-background-and-scheduled-work.md`.

**Shared rate limits.** With more than one API process set `REDIS_URL=redis://host:6379`; the limits are then counted in Redis. If Redis is unreachable the API does not slow down and does not lose its limits: after three failures in a row a circuit breaker stops asking Redis (for 5 s, then one trial call) and each API process counts in its own memory, so the limit still holds per process (with N processes, up to N times the allowance, never unlimited); it logs `rate-limit store: Redis is failing` once. Probes (`/api/health*`, `/api/metrics`) never use Redis. ✅ Two app instances shared one allowance through a real Redis (`REDIS_TEST_URL=redis://localhost:6379 npm test -w @qb/api`); an outage and a recovery were drilled against a fake Redis that speaks the protocol (`apps/api/test/drill.test.ts`, T-41). 📝 Not exercised: recovery against a real Redis server (none was available), TLS to Redis (`rediss://` is accepted).

## Images, tags and pins (T-46)

Marks as above. Verified 2026-12-07 in a throwaway project (`-p qbt46`, own ports and volume) on commit `042ef19f6535`.

**Names.** Every image of ours is `${IMAGE_REPO:-qb}/<api|migrate|web>:${IMAGE_TAG:-dev}` and carries the commit as the label `org.opencontainers.image.revision`. Locally you get `qb/api:dev`; `IMAGE_TAG=$(git rev-parse --short=12 HEAD) docker compose build` names and labels a build with its commit ✅ (`docker image inspect qb/api:<sha> --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'` printed the sha, for all three images). The `worker` is the `api` image and has no `build:` of its own: two services building one image name at once collide ("image already exists"), so start it with the stack (`docker compose up -d`), not alone on a clean machine.

**Pins.** Every base image (`node`, `nginx-unprivileged` in the Dockerfiles; `postgres`, `redis`, `caddy` in compose) is `tag@sha256:<digest>` of the **multi-arch index**. To update one: `docker buildx imagetools inspect <tag>` and copy the top `Digest:` line, or let the weekly Dependabot pull request do it. Do not copy a digest from a platform-specific line: an arm64 Mac and amd64 CI would not both pull it.

**Health.** The web image has its own `HEALTHCHECK` (`wget` on 127.0.0.1:8080), so `docker run` and compose both see it ✅ (`web ... (healthy)`). The API image has none on purpose: the worker uses it and serves no HTTP. The API's check is in `compose.yaml`.

**Layer cache.** Manifests, then `npm ci`, then source. ✅ Touching one source file rebuilt only from `COPY apps/api`; both `npm ci` layers were `CACHED`.

**Publishing (T-46).** A push to `main` that passes every job ends in `publish`, which pushes `api`, `migrate` and `web` to `ghcr.io/<owner>/<repo>/<name>:<first 12 characters of the commit>` and prints each digest in the job summary. There is no `latest`. `publish` builds nothing: the scan job saves the three images it scanned (`docker save`, an artifact kept one day) and `publish` loads them, so what is pushed is what was scanned. `scripts/publish-images.sh <registry path> <tag> [ids file]` does the checking and pushing, and runs the same on a laptop. ✅ Run here against a local `registry:2`, and on the first merge to `main` for real: a registry that refuses a push now fails the job (it used to be reported as success) on port 5055 (the three images saved, untagged, loaded again, pushed; the registry reported the same digests the script printed; a wrong id for one image made it exit 1 with **nothing** pushed, not even the two that matched). 📝 Not run on GitHub: the `publish` job itself, the registry log-in with `GITHUB_TOKEN`, the artifact upload and download (the three images were a 734 MB tar here, so each push to `main` moves about that much for a day), and the package being created under the repository. Static check: `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.7` is clean. The images are `linux/<this machine's architecture>` only: the runner is amd64, so what CI publishes is amd64; a multi-platform build is not done.

**Deploying a published version (T-46).** `deploy/deploy.sh <tag> [migrate|rollout]` runs on the target host, in the folder with `compose.yaml` and `.env` (no source and no build needed), with `IMAGE_REPO=ghcr.io/<owner>/<repo>`. `migrate` pulls the images and runs the new tag's migrate job; if it fails the script stops and nothing else changes. `rollout` pulls `api` and `web`, runs `docker compose up -d --no-build --wait` (returns only when every service is running and healthy, and fails if one exits) and appends `<time> <tag>` to `.release-log`. A rollback is the same script with an earlier tag. ✅ Run here against a local registry in a throwaway project (`qbrel`, a folder holding only `compose.yaml`, the script and a `.env`): a clean deploy (the running image ids were the scanned ids; after untagging the local copy and pulling again, the pulled id was still the scanned one); a failed migration (exit 1, old version serving, log unchanged); a worker that exits 0 three seconds after starting (exit 1, "deployed" never printed, log unchanged: `--wait` catches the failure T-45 shipped); a rollback to the earlier tag (healthy again). The control flow is also a test with a stub `docker` (`apps/api/test/deploy.script.test.ts`). 📝 Not exercised: any real host, SSH, or `deploy.yml` on GitHub (subtask 4).

**Promotion and approval (T-46).** `.github/workflows/deploy.yml` deploys a tag that CI already published; it builds nothing. Staging: after CI succeeds on a pushed commit to `main`, only if the repository variable `AUTO_DEPLOY_STAGING` is `true` (off until a staging host exists). Production: only by hand (Actions > Deploy > Run workflow > `production` + the 12-character tag that ran on staging); it never runs by itself. Each run first checks the three images exist for that tag and prints their digests in the summary, so staging and production can be compared; then it copies `deploy/deploy.sh` and `compose.yaml` **of the commit being deployed** to the host and runs `migrate` and then `rollout` as two steps.

**Setting it up (manual: none of this is in the repository, so none of it has been run).**

1. Settings > Environments: create `staging` and `production`.
2. `production`: tick **Required reviewers** and add at least one person who is not the one who runs the workflow; consider **Prevent self-review**. Without this, `environment: production` does not ask anyone anything.
3. In each environment set the variables `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_DIR` and the secrets `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS` (`ssh-keyscan <host>` output, checked against the host by another route). Different hosts per environment; never the same key.
4. On each host: Docker with Compose v2, the folder `DEPLOY_DIR` holding that environment's `.env` (the secrets stay there; the workflow never copies it), and `docker login ghcr.io` once with a read-only token, because the packages are private by default.
5. Optional: set the repository variable `AUTO_DEPLOY_STAGING` to `true`.
6. Prove the gate once, and write the date here: run the workflow for `production` and see it **wait for approval**, then reject it and see nothing happen. 📝 Not done.

**What is checked, and what is not.** `apps/api/test/deploy.workflow.test.ts` pins the rules of the file (production is never automatic, one environment's deploys queue and are never cancelled, no expression is pasted into a shell script, the host key is checked, the tag is 12 hex characters, migrate runs before rollout, the key is removed after a failure, nothing is built, no write access to packages); thirteen deliberate edits were each caught. 📝 Not run: the workflow on GitHub, the approval prompt, SSH to any host, the registry log-in. Not built: refusing a production deploy of a tag that has not been on staging (a rollback to an older tag would fail such a check, and this repository cannot test the GitHub deployments API from here, so the approver is told to check; `docs/runbook-rollback.md`).

