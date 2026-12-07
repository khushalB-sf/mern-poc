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

*(filled in as the commits land)*

## What changed from the plan

*(filled in as the work finishes)*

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

**Subtask 4 (promotion with an approval step).**

| What | Result |
|---|---|
| `apps/api/test/deploy.workflow.test.ts` (9) | Pass. Mutation check, thirteen edits (production environment name removed; production made an automatic target; auto-deploy switch removed; scheduled CI runs allowed to deploy; failed CI allowed to deploy; deploys cancellable; an input pasted into a shell script; host-key checking off on the copy; tag check removed; rollout before migrate; key left behind after a failure; a build step added; write access to packages): **all thirteen applied and all thirteen made a test fail** |
| `prettier --check .github` | Clean |
| `actionlint` on `deploy.yml` | **Not run**: the Docker daemon had stopped answering by then (the disk was full, see Gotchas 11), and there is no local copy. Run it before the first push: `docker run --rm -v "$PWD:/repo" -w /repo rhysd/actionlint:1.7.7` |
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
11. **The disk filled and Docker stopped answering.** The drills left a 734 MB image tar in the scratch folder, several image builds and a local registry; the data volume hit 100% (the failure `docs/docker.md` already lists) and every `docker` command, even `docker ps`, hung and ignored a timeout. Freed the tar (700 MB) and the scratch files, which were mine; did **not** restart Docker Desktop, because that would have interrupted the running `qb` stack. Lesson: when a drill saves images, delete the tar in the same command, and look at `df -h` before a long Docker session.
12. **A `;` instead of `&&` committed past a failing lint.** `eslint … && echo ok; git add … && git commit` let the commit go through with one lint error (an unused initial assignment in my own test). Caught by reading the output, fixed and amended before anything was pushed. Never put `;` between a check and the commit it guards.
13. **BSD `sed -i` again** (it was already a T-45 gotcha): `sed -i 's/…/…/' file` on macOS reads the next argument as a backup suffix, aborted the `&&` chain, and a later command ran in the wrong directory. Multi-line or repeated edits go in a Python script.

## How to verify

*(filled in as the work finishes)*

## Check yourself

*(filled in as the work finishes)*
