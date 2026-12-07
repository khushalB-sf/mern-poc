#!/bin/sh
# Deploy one published version (T-46). Runs ON the target host, in the folder that holds compose.yaml and .env; the workflow
# (.github/workflows/deploy.yml) copies this script there and calls it. Nothing is built here: the images were built and scanned in CI
# and pushed under the commit's tag, and this pulls exactly that tag, so what runs is what was published.
#
#   IMAGE_REPO=ghcr.io/owner/repo deploy/deploy.sh <tag> [migrate | rollout]
#
# Two stages, in this order (no argument runs both):
#   migrate  pull the images and run the migrate image of THIS tag against the database. If it fails the script stops, the stack is
#            untouched, and the old version keeps serving. It is only safe to run first because migrations are expand-and-contract:
#            the version that is running now must keep working on the schema the new one needs (docs/runbook-migrations.md).
#   rollout  start the new api, worker and web, wait until each is healthy, and write the tag to .release-log.
# A rollback is this same script with an earlier tag (docs/runbook-rollback.md). It never runs a down-migration.
set -eu
tag=${1:?usage: deploy.sh <tag> [migrate|rollout]}
step=${2:-all}
: "${IMAGE_REPO:?set IMAGE_REPO, e.g. ghcr.io/owner/repo}"
export IMAGE_REPO IMAGE_TAG="$tag"
log=.release-log

migrate() {
  docker compose pull migrate api web
  echo "migrate: applying the migrations of $tag"
  docker compose run --rm migrate
}

rollout() {
  previous=$(tail -n 1 "$log" 2>/dev/null | cut -d' ' -f2 || true)
  docker compose pull api web
  # --no-build: never build on the host. --wait: return only when every service is running and healthy, and fail if one exits (a worker
  # that logs "started" and then exits 0 was exactly the kind of failure this catches); one-shot services that finished are fine.
  docker compose up -d --no-build --remove-orphans --wait --wait-timeout 180
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $tag" >> "$log"
  echo "deployed $tag (previous: ${previous:-none}; to go back: deploy.sh ${previous:-<tag>})"
}

case "$step" in
  migrate) migrate ;;
  rollout) rollout ;;
  all) migrate && rollout ;;
  *) echo "unknown step: $step (migrate | rollout)" >&2; exit 2 ;;
esac
