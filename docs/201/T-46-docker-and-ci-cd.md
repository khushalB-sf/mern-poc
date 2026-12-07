# T-46 · Docker and CI/CD: ship the bytes you scanned, run migrations before the app, promote without rebuilding, and know how to go back

**Audience:** a junior developer or trainee engineer who has never seen this repo.
**201 modules practised:** 2.10 *Docker* (pinned bases, image identity, health checks) and 2.11 *CI/CD* (publish, migration stage, promotion with approval, rollback).
**Branch:** `feat/T-46-docker-and-ci-cd` (cut from `dev`). **One commit per Zoho subtask**, in this order: (1) Dockerfile review → (2) build and push images on merge to main → (3) migrations as a pipeline stage → (4) promote dev → staging → prod with an approval step → (5) rollback runbook.

> How to read this: each decision says **What**, **Why**, **How**, and what we **rejected**. The decisions were written *before* the code. The sections after them (what changed from the plan, results, gotchas) are filled in as the work finishes.

## The problem in plain words

Before this task the pipeline proved that the code was good and then stopped. `ci.yml` lints, tests, builds and scans, but **nothing is published**: the three images exist only inside a CI runner for a few minutes. So there is nothing to deploy, and the question "what exactly is running in production?" has no answer you can check.

- **No image identity.** A local build is `interview-qb-api`, with no version. Two people building the same commit get images with different bytes if a base tag moved between the builds (`node:22-bookworm-slim` is a moving tag).
- **No published artifact.** Without a registry, "deploy" means "build on the server", which is a different build from the one CI tested.
- **Migrations are not a stage.** `compose.yaml` runs `migrate` before `api`, which is right on one machine, but nothing says that a *pipeline* must run it before it rolls out new app code, or what happens to the rollout when it fails.
- **No promotion or rollback.** There is no path from a merged commit to staging to production, no approval step, and no written answer to "the new version is bad, now what, and what happens to the database?"

## What the system does today (confirmed, not assumed)

Read from the files before deciding anything:

- Both Dockerfiles are multi-stage and run as a non-root user (`node`, uid 101 for nginx). The API image has no npm and no Prisma CLI; `migrate` is its own target of the same Dockerfile (T-43).
- `ci.yml` already has an `images` job that **builds all three images and scans them with Trivy** (T-43). The 201 row 2.10 still says "no image scanning": that text was stale and is corrected here.
- Dependabot already watches the `docker` and `docker-compose` ecosystems, weekly, into `dev` (T-43).
- The `worker` service (T-45) is the API image started with `node dist/worker.js`; it has no HTTP server.
- There is **no deployment target in this repo**: no server, no cluster, no cloud account. That is the one thing this task cannot invent, so it builds to a seam (Decision 4) and says so.

## Decision 1: review the Dockerfiles, and change only what the review finds

**What the review checked, and what it found.**

| Question | Finding | Action |
|---|---|---|
| Is the layer order cache-friendly? | Both files copy the manifests, run `npm ci`, and only then copy source. Measured (Results): touching a source file left both `npm ci` layers `CACHED`. | **No change.** Reordering something that already works is churn. |
| Are base images pinned? | `FROM node:22-bookworm-slim` is a tag, and tags move. | Pin every external `FROM` (and the three third-party images in compose) as `tag@sha256:<digest>`. |
| Does the web image check its own health? | Only compose did, so `docker run` of the image alone showed no health. | `HEALTHCHECK` in `apps/web/Dockerfile`; compose inherits it, so there is one copy. |
| Does the API image need a `HEALTHCHECK` too? | The `worker` runs the same image and serves no HTTP: a check on port 4000 would mark it unhealthy for ever. | **No.** The API's check stays in compose, where it belongs to the *service*. |
| Is an image traceable to a commit? | No. | `ARG GIT_SHA` → `LABEL org.opencontainers.image.revision`, and compose names the images `…/api:<sha>`. |

**Why a digest, and which one.** A tag is a name someone can move; a digest is the content. `tag@sha256:…` keeps the human-readable tag *and* the exact bytes, and it is the form Dependabot's docker ecosystem recognises, so the pins keep being bumped by pull request instead of rotting. The digest must be the **multi-arch index** digest (`docker buildx imagetools inspect <tag>`, the top `Digest:` line), not the digest of one platform's manifest: this was written on an arm64 Mac and CI runs amd64, and a per-platform digest would pull on one and fail on the other.

**Why the SHA label goes last.** `ARG GIT_SHA` changes on every commit. A changed `ARG` invalidates every layer *after* it, so declaring it early would defeat the cache the review just confirmed. A test checks the label comes after the last `npm ci`.

**Why compose names images by tag.** `image: ${IMAGE_REPO:-qb}/api:${IMAGE_TAG:-dev}` gives the same name in three places: a local build (`qb/api:dev`), CI's push (`ghcr.io/<owner>/<repo>/api:<sha>`) and a deploy (`pull` exactly that). One name scheme, three uses, no translation to get wrong.

**Rejected.** *Pinning in a lock file or a script*: the Dockerfile is where the pull happens; a second file is a second thing to forget. *Tag `latest`*: it says nothing about what is running and cannot be rolled back to. *A HEALTHCHECK in the API image that tolerates the worker*: more code to make an image lie less.

## Decision 2: publish on merge to `main`, and push the bytes that were scanned

**What.** A `publish` job that runs **only on a push to `main`** (never on a pull request, so a stranger's branch cannot write to the registry) and only after the checks, the secret scan, the end-to-end tests and the image scan have passed. It pushes `api`, `migrate` and `web` to GitHub's registry (GHCR) tagged with the 12-character commit SHA, and prints each image's digest in the job summary.

**Why push the *scanned* bytes.** If `images` builds and scans, and `publish` builds *again* and pushes, the pushed image is a second build. Two builds of one commit are not guaranteed to match (a package mirror, a moved apt index), so "we shipped what we scanned" would be an assumption. The `images` job therefore saves the images with `docker save` as a workflow artifact, and `publish` loads that artifact and pushes it. Only that makes the claim true.

**Why only the SHA, no `latest`.** A SHA names one commit for ever. A tag that is overwritten cannot be promoted or rolled back to, and a deploy by `latest` cannot be audited afterwards.

**Why `packages: write` on this one job.** The workflow's default permission is read-only (T-43). The write permission is given to the single job that needs it, so a compromised test step cannot publish.

**How.** The registry login is `docker login --password-stdin` with the job's own `GITHUB_TOKEN`, not a third-party action (one less thing in the supply chain). GHCR rejects upper-case names and the repository owner here has capitals, so the path is lower-cased in the shell (`${GITHUB_REPOSITORY,,}`).

**Rejected.** *Build and push in one `docker/build-push-action` step*: it is convenient and it builds a second time. *`latest` plus a SHA tag*: two tags is how people end up deploying the moving one. *Publishing from pull requests to a `pr-123` tag*: useful for previews, and a write path for forks; not needed here.

## Decision 3: migrations are a stage that runs before the rollout and can stop it

**What.** The deploy runs the `migrate` image **at the same tag as the new app** against the target database, and only if that succeeds does it start the new `api` and `worker`. A failed migration stops the deploy with the old version still serving.

**Why the order.** New app code often needs the new schema, so the schema goes first. The rule that makes "schema first" safe is the expand/contract discipline of T-32 (`docs/runbook-migrations.md`): the migration only *adds*, so the **previous** app version keeps working on the **new** schema. That is also what makes the stage safe to fail halfway and what makes a rollback possible (Decision 5). This task enforces the *order*; T-32 is what makes the order safe.

**Why `cancel-in-progress: false` for deploys.** `ci.yml` cancels a superseded run, which is right for tests. A deploy cancelled in the middle of a migration is the opposite of what anyone wants: the deploy jobs queue per environment and never cancel each other.

**Rejected.** *Running migrations from the app's start-up* (the `migrate` job exists so the API image has no Prisma CLI and no DDL rights to forget). *A manual migration step*: it is the step people skip.

## Decision 4: one deploy script, and a workflow that promotes a tag, not a build

**What.** `deploy/deploy.sh <environment> <tag>` runs *on the target host*: pull the images for that tag, run the migrate job, bring the stack up with `--no-build`, wait until it is healthy, and append the tag to a release log. A workflow, `deploy.yml`, calls it for the `staging` environment after a publish, and for `production` only after a person approves.

**Promotion means the same image, not a new build.** Staging and production run the **same digest**. The workflow never builds; it is given a SHA that `publish` already pushed, and the deploy checks that what is running is what was pushed. If production were rebuilt from the same commit, you would have tested one image and shipped another.

**The approval is a GitHub Environment, and that is configuration, not code.** `environment: production` in a workflow does nothing by itself: *Required reviewers* are set in the repository's Settings → Environments. The repo cannot contain that setting, so the checklist is written down and the record marks it as **not exercised** rather than claiming a gate that nobody has seen block.

**The deploy target is a seam, not a decision made for you.** This repo has no server. The script is plain Docker Compose over SSH because that is the smallest thing that matches how the repo already runs (`compose.yaml`); if the team's target is Kubernetes or a PaaS, only `deploy.sh` and the SSH step change, and the tagging, scanning, promotion and rollback rules stay. Until `DEPLOY_HOST` is configured the job says plainly that nothing was deployed.

**Rejected.** *A deploy tool or Helm chart*: infrastructure this repo does not have. *Deploy on every push to `dev`*: `dev` is where work lands; staging gets what `main` published. *Auto-deploy to production*: the point of an approval is that a person looked.

## Decision 5: rollback is a redeploy of an earlier tag, and the database does not roll back

**What.** `deploy.sh production <previous sha>`: the same script, an older tag. Nothing about rollback is special, which is the point: a rollback path nobody exercises until an incident is a path that does not work.

**Why the database is not rolled back.** A down-migration run against live data can destroy rows that the new version wrote. So we do not run one. Rollback is safe **only while the old app works on the new schema**: that is the contract of expand-and-contract (Decision 3). A migration that breaks it (a dropped column the old app reads) cannot be rolled back by redeploying; it needs a forward fix. The runbook says which kind of change each migration is *before* it is merged.

**What is measured, not argued.** The one claim worth testing is "an older image runs against a newer schema". The record builds the image from the commit **before** the `job_run` migration (T-45) and starts it against the current schema.

**Rejected.** *Down migrations as the rollback*: not reversible once rows exist. *Restore from backup as the first response*: it is the last resort, it loses everything since the dump, and it is documented as that.

## What each commit changes in the 201 rows

| Commit | 201 rows |
|---|---|
| `fix`: the worker stays running without Redis | none (a T-45 fault found on the way); the lesson is in 2.8/2.9's evidence |
| 1. Pin base images, web `HEALTHCHECK`, images named and labelled by commit | 2.10 |
| 2. Publish the scanned images to GHCR on merge to `main` | 2.11 |
| 3. Migrations are a deploy stage that can stop the rollout | 1.7 (the one thing it listed as missing), 2.11 |
| 4. A deploy workflow that promotes a tag, production behind an approval | 2.11 |
| 5. The rollback runbook | 2.11 |
| Rows after T-46 | 1.7 **Built**, 2.10 **Built**, 2.11 stays **Partly**, now closed by T-47 (a real target): the publish and deploy workflows have never run on GitHub, the approval prompt has never been seen, and there is no host |

## What changed from the plan

- **A bug fix came first.** The plan had five commits; a sixth (the worker fix) was added at the front because the stack the deploy has to bring up did not stay up.
- **One deploy job, not two.** The plan had `migrate` and `rollout` as separate workflow jobs. A protected environment asks for approval **per job**, so production would have asked twice. They are two steps of one job, which the log still shows separately.
- **`deploy.sh` has two steps** (`migrate`, `rollout`), not one, so the stages can be run, drilled and pointed at on their own.
- **"Only deploy to production a tag that ran on staging" is not built.** It needs the GitHub deployments API, which cannot be tested from here, and a rollback to an older tag would fail it by design. The approver is told to check (`docs/docker.md`).
- **The worker no longer has its own `build:`** (Gotchas 2).
- **The tasks-page entry is held** until the pull request exists: that page requires a real PR link. The text is ready; add it in the same kind of commit T-45 used.

## Results

Everything below was run on this branch; the commit is named where it matters.

**Subtask 1 (Dockerfile review).**

| What | Result |
|---|---|
| Layer order, measured: build the API runtime image, append a comment to one source file, build again | Both `npm ci` layers (`build` 6/9 and `runtime` 7/9) `CACHED`; rebuilt from `COPY apps/api` on. No change needed. |
| Throwaway project `-p qbt46` on `042ef19f6535`: `docker compose up -d --build` | `api` healthy, `web` healthy, `migrate` exited 0; `curl :13046/` 200, `/api/health` `{"status":"ok"}` |
| Image labels | `org.opencontainers.image.revision` = `042ef19f6535` on `qb/api`, `qb/migrate`, `qb/web` |
| Web image health check | Present in the image config (`["CMD-SHELL","wget -q -O /dev/null http://127.0.0.1:8080/ \|\| exit 1"]`); compose defines none and the container still reports `(healthy)` |
| New tests `deploy.images.test.ts` (13) | Pass. Mutation check: eight deliberate faults (unpin the API's runtime `FROM`, the nginx `FROM`, and caddy in compose; remove the web `HEALTHCHECK`; add one to the API image; give the worker another image name; drop `GIT_SHA` from a service; move `ARG GIT_SHA` ahead of `npm ci`). The script checked each fault had been applied; **all eight made a test fail**, and the files were restored afterwards. |
| The worker in the default stack | Found dead (see Gotchas 1). Fixed in its own commit `f3be36a`; after the fix the container was still running at 36 s (it had died at 11 s). |

**Subtask 3 (migrations as a stage).** Drills run in a throwaway project `qbrel` (own ports and volume) from a folder holding only `compose.yaml`, `deploy.sh` and a throwaway `.env`, pulling from a local `registry:2`.

| Drill | Result |
|---|---|
| `./deploy.sh test0001` on an empty host | Pulled, migrated, started; `api`, `web` healthy, `worker` up; `/api/health` `{"status":"ok"}`, web 200; `.release-log` had the tag. Running image ids equal the scanned ids; after `docker rmi` of the local registry tag and a fresh `docker pull`, the pulled id was still the scanned id |
| A migrate image whose last migration is `SELECT 1/0`, deployed over the healthy version | **`deploy.sh` exit 1**; Prisma `P3018 ... division by zero`; **release log unchanged**; `api`, `web`, `worker` still the old tag and healthy, `/api/health` ok; `_prisma_migrations`: the broken row *not finished, not rolled back* |
| An api image whose worker exits 0 after 3 s (the T-45 failure, on purpose) | **Exit 1**, `container qbrel-worker-1 exited (0)`, "deployed" never printed, release log unchanged |
| Rollback: `./deploy.sh test0001` after that | Exit 0, all healthy, log appended |
| `deploy.script.test.ts` (7, with a stub `docker`) | Pass. Mutation check, eight faults: **seven caught**; one (`migrate; rollout` instead of `migrate && rollout`) was *not*, and is an **equivalent mutant**: under `set -e` a failed `migrate` still ends the script. Both guards removed together **were** caught. So either one alone holds, and both are kept (one is a belt, one braces; the test fails if both go) |

**Subtask 5 (rollback runbook).** `docs/runbook-rollback.md`, with each claim marked as run or not.

| Claim | Status |
|---|---|
| A rollout that failed leaves a mixed state, and `deploy.sh <earlier tag>` returns it to healthy with the tag appended to the log | **Drilled** (Subtask 3's table: the worker that exits, then the rollback; exit 0, all healthy, `/api/health` ok) |
| A failed migration needs no rollback: the old version is untouched | **Drilled** (the `SELECT 1/0` run) |
| `deploy.sh` cannot run a down-migration, remove a volume or tag `latest` | **Tested** (`deploy.script.test.ts`, the last test) |
| An image built from the commit before the T-45 migration runs healthy against the current schema | **Measured** (after Docker was restarted). Image built from `35f95da` (no `job_run` migration), throwaway project `qbroll` migrated to the current schema, old image run against it on its own network: `/api/health/ready` ok, sign-in as a seeded user, `GET /api/questions` 200 with data, zero error-level log lines. Only an additive migration was tried; the not-safe rows of the runbook's table remain reasoning |
| How long requests fail while Compose recreates `api` on one host | **Not measured**; written down as a gap and as T-47's work |
| The approver-not-available path (SSH to the host) | **Not run**; it is a procedure, and the runbook says it bypasses the approval on purpose |

**Subtask 4 (promotion with an approval step).**

| What | Result |
|---|---|
| `apps/api/test/deploy.workflow.test.ts` (9) | Pass. Mutation check, thirteen edits (production environment name removed; production made an automatic target; auto-deploy switch removed; scheduled CI runs allowed to deploy; failed CI allowed to deploy; deploys cancellable; an input pasted into a shell script; host-key checking off on the copy; tag check removed; rollout before migrate; key left behind after a failure; a build step added; write access to packages): **all thirteen applied and all thirteen made a test fail** |
| `prettier --check .github` | Clean |
| `actionlint` 1.7.7 on `ci.yml` and `deploy.yml`; `shellcheck` (`koalaman/shellcheck:stable`) on `deploy/deploy.sh` and `scripts/publish-images.sh` | Run after Docker was restarted (it could not be run when the disk was full, Gotchas 11). All clean, exit 0 |
| The workflow on GitHub, the approval prompt, SSH | **Not run.** Nothing in this repository can run them. The setting that makes production wait for a person is a checklist in `docs/docker.md`, marked not exercised |

**Subtask 2 (build and push on merge to main).**

| What | Result |
|---|---|
| `actionlint` 1.7.7 on the workflows (pinned container) | Clean (after replacing an unquoted `$args` with a bash array, which it flagged) |
| `scripts/publish-images.sh` end to end, local `registry:2` on port 5055: tag the three images as the scan job does, record their ids, `docker save` (734 MB), untag, `docker load`, run the script | Exit 0; the registry's catalogue had `qb/api`, `qb/migrate`, `qb/web`; `docker buildx imagetools inspect` reported the same digests the script printed |
| The same with one image id altered in the ids file | Exit 1, message names the image and both ids, **no tag pushed for any of the three** (the check runs before the first push) |
| Eight more tests in `deploy.images.test.ts` (21 in all). Mutation check: eight faults (publish also on pull requests; publish not waiting for `e2e`; `packages: write` on another job; `publish` rebuilding; also tagging `latest`; artifact kept on pull requests; cancelling runs on `main`; the id check removed) | **All eight made a test fail.** The first run of this check reported seven: the `latest` fault had not been applied (my replace text did not match the file), so it proved nothing; it was redone with a pattern that applied |

## Gotchas

1. **The T-45 worker exited on its own in the default stack.** Found only because this task started the whole stack and looked at `docker compose ps`: `worker  Exited (0)`. The maintenance timer is `unref()`'d on purpose, with no Redis nothing else keeps the event loop busy, and when the idle Postgres connections closed (about 10 s) the process ended with code 0, no error, no log. The housekeeping jobs never ran, and compose's `restart: no` meant nothing noticed. T-45 had verified the worker only with the `queue` profile, whose Redis connection kept it alive. **How the test was made honest:** the first version waited 3 s and *passed without the fix*, because the connections were still open; the lifetime was then measured in compose (`FinishedAt - StartedAt = 11.3 s`) and the test waits 14 s. A test that passes on the broken code is worse than none. The lesson for the deploy in Decision 4: "started" is not "healthy", so the deploy waits and then checks the worker too.
2. **Two services, one image name, two parallel builds.** Giving `api` and `worker` the same `image:` made `docker compose build` export `qb/api:<sha>` twice at once: `image "docker.io/qb/api:...": already exists`. They had different default names before, which hid it. The worker no longer builds; it names the image `api` builds. The cost is written next to it: the worker cannot be started alone on a machine that has never built the image.
3. **A comment can satisfy or break a text test.** The T-45 test `not.toMatch(/build:/)` matched my explanatory comment containing the word `build:`. Anchor the pattern to the key (`/^ {4}build:/m`).
4. **An image id is the manifest digest here, and would not be on a runner.** On this machine (Docker's containerd image store) `docker image inspect .Id` equals the registry digest, so the table rows look duplicated. On a classic overlay2 store they differ. The script therefore compares id with id (before and after the artifact round trip) and only *reports* the registry's digest; it never assumes one is the other.
5. **The artifact is big.** The three images are 734 MB as a tar. It is kept one day and uploaded only for pushes to `main`, never pull requests. If that becomes a cost, the alternative is to push the scanned image under a `scan-<sha>` tag first and re-tag it on success, at the price of a tag that exists before it is vetted.
6. **A cancelled publish is worse than none.** `ci.yml` cancelled a superseded run on every ref. On `main` that could stop the run between the first and the second `docker push`. `cancel-in-progress` is now false for `main` (a test pins it).
7. **A failed migration blocks the next deploy, by design.** After the drill the broken row sat in `_prisma_migrations` as not finished; every later `migrate` would refuse until it is resolved (`prisma migrate resolve`, `docs/runbook-migrations.md`). I cleared it by `DELETE` in the throwaway database only; never do that to a real one.
8. **`--wait` and a service with no health check.** `worker` has none, so Compose treats "running" as healthy: it would not notice a worker that hangs, only one that exits. The exit case is the one that happened (gotcha 1) and is drilled; a hung worker is still caught only by the stale-job alert from T-45.
9. **`$n:$T` in zsh.** zsh read `:$T` as a modifier ("bad substitution"). Brace variables next to a colon: `${n}:${T}`.
10. **`docker build` is a prefix of `docker buildx imagetools`.** The first version of the "builds nothing" test matched the digest lookup it was meant to allow. A pattern for a forbidden command needs a word boundary (`/docker (buildx )?build\\b/`), and every such test needs the "is it vacuous or over-broad" look that the mutation check gives.
11. **The disk filled and Docker stopped answering.** The drills left a 734 MB image tar in the scratch folder, several image builds and a local registry; the data volume hit 100% (the failure `docs/docker.md` already lists) and every `docker` command, even `docker ps`, hung and ignored a timeout. Freed the tar (700 MB) and the scratch files, which were mine; did **not** restart Docker Desktop on my own, because that would have interrupted the running `qb` stack; I asked, was told to restart it once the running test suite finished, and did. That suite had hung for 48 minutes with no output (its Postgres sat behind the wedged daemon), so I stopped it, force-stopped Docker Desktop (a polite quit did not work), relaunched it, and started the user's `interview-qb-db-1` and `interview-qb-api-1` again (they had exited 255 when the daemon was killed): both healthy, the `interview-qb_pgdata` volume intact, `/api/health/ready` ok. The full API suite was then rerun: 72 files passed, 1 skipped; 1191 tests passed, 19 skipped, 5 expected failures (exit 0). Lesson: when a drill saves images, delete the tar in the same command, and look at `df -h` before a long Docker session.
12. **A `;` instead of `&&` committed past a failing lint.** `eslint … && echo ok; git add … && git commit` let the commit go through with one lint error (an unused initial assignment in my own test). Caught by reading the output, fixed and amended before anything was pushed. Never put `;` between a check and the commit it guards.
13. **BSD `sed -i` again** (it was already a T-45 gotcha): `sed -i 's/…/…/' file` on macOS reads the next argument as a backup suffix, aborted the `&&` chain, and a later command ran in the wrong directory. Multi-line or repeated edits go in a Python script.
14. **The first real publish was green with two images missing.** On the merge to `main`, GHCR answered `denied` to the push of `migrate` and `web` (`api` went through), and `publish` still finished green: the script read the digest with `docker push … | tee … | sed … | tail -1`, and under `sh -e` without `pipefail` a pipeline's status is its last command's, so the failed push left an empty digest and exit 0. The only sign was an empty digest cell in the job summary. My local drills used a registry that never refused anything, so the failure path was never run. Fixed: the script now decides on the push's own exit status and also fails when no digest is reported; `apps/api/test/deploy.publish.test.ts` runs the script against a stub `docker` that denies a push, prints no digest, or prints a digest and then fails (red before the fix; four faults mutation-checked, all applied and all caught; the first run left two uncaught because the two guards overlap, so a test was added that pins the exit-status guard alone). The `denied` itself is a GHCR package-permission matter, not code: see the pull request.

## How to verify

```sh
# 1. The static checks and the deploy script's control flow (no Docker, no database for these four):
cd apps/api && npx vitest run test/deploy.images.test.ts test/deploy.script.test.ts test/deploy.workflow.test.ts test/jobs.deploy.test.ts
# 2. The worker stays up with no Redis (needs Postgres from .env; takes about 17 s):
npx vitest run test/jobs.process.test.ts
# 3. Lint the workflows and the scripts, from containers (clean when last run):
docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.7
docker run --rm -v "$PWD/deploy:/s" koalaman/shellcheck:stable /s/deploy.sh
docker run --rm -v "$PWD/scripts:/s" koalaman/shellcheck:stable /s/publish-images.sh
# 4. Publish and deploy end to end against a local registry, in a throwaway project (never your own stack):
docker run -d --name qbt46-registry -p 127.0.0.1:5055:5000 registry:2          # not 5000: macOS AirPlay holds it
#    build the three images as ci.yml does, tag them qb-<name>:scan, write image-ids.txt, `docker save`, `docker rmi`, `docker load`
scripts/publish-images.sh localhost:5055/qb test0001 image-ids.txt
mkdir host && cp compose.yaml deploy/deploy.sh host/ && $EDITOR host/.env         # throwaway values, own ports
cd host && COMPOSE_PROJECT_NAME=qbrel IMAGE_REPO=localhost:5055/qb ./deploy.sh test0001
#    then the drills in Results: a migrate image whose last migration is SELECT 1/0; an api image whose dist/worker.js exits after 3 s;
#    a rollback with ./deploy.sh test0001
# 5. Clean up only what you created: `docker compose -p qbrel down -v`, `docker rm -f qbt46-registry`, then delete the tar.
```

## Check yourself

1. Why is a base image pinned as `tag@sha256:…` and not just a digest, and why must it be the **index** digest? What would break on CI if it were an arm64 digest? *(Decision 1)*
2. Both Dockerfiles copy the manifests, run `npm ci`, then copy source. What did the review measure to leave that alone, and why is `ARG GIT_SHA` the *last* thing in each file? *(Decision 1, Results)*
3. Why does the API image have no `HEALTHCHECK` while the web image has one? *(Decision 1; the worker)*
4. `images` builds and scans; `publish` pushes. Why does `publish` not build again, and what does the image-id check in `publish-images.sh` prove that a rebuild would not? *(Decision 2)*
5. Why is there no `latest` tag, and why does `publish` run only on a push to `main` and only after four other jobs? *(Decision 2)*
6. A new migration makes `migrate` exit 1. What is running afterwards, what does the release log say, and what must a person do before the next deploy can pass? *(Decision 3; the `SELECT 1/0` drill)*
7. What makes "migrate first" safe, and what kind of migration would break it? Where is that rule written down? *(Decision 3; `docs/runbook-migrations.md`)*
8. `up --wait` fails the deploy when a worker exits 0 three seconds after starting. Which T-45 bug is that, and what does `--wait` still **not** catch? *(Gotchas 1 and 8)*
9. Why are the two deploy steps in one job and not two, and why does `cancel-in-progress` stay `false` there but is `true` for branches in `ci.yml`? *(What changed from the plan; Decision 3)*
10. `environment: production` is in the workflow. Why does that not, by itself, make anyone approve anything, and what has to be done outside the repository? *(Decision 4; `docs/docker.md`)*
11. Production is running a bad tag and the previous one is `a1b2c3d4e5f6`. What do you run, what happens to the database, and when is that **not** safe? *(Decision 5; `docs/runbook-rollback.md`)*
12. After a rollback, why must the bad commit also be reverted on `main`? *(runbook section 2)*
