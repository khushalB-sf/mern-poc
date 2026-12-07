#!/bin/sh
# Push the three images the scan job built, under their commit tag (T-46). Used by the `publish` job in ci.yml; runs the same way on a
# laptop against any registry (the log-in is the caller's job).
#
#   scripts/publish-images.sh <registry path> <tag> [ids file]     e.g.  ghcr.io/owner/repo  0123456789ab
#
# Before pushing it checks that each loaded image is the one that was scanned: the ids file (written by the scan job, `<name> <id>` per
# line) holds the image id at scan time, and an image id is a hash of the image's content. Prints one markdown table row per image
# with the digest the registry reported, for the job summary.
set -eu
repo=${1:?registry path, e.g. ghcr.io/owner/repo}
tag=${2:?tag}
ids=${3:-image-ids.txt}
for name in api migrate web; do
  now=$(docker image inspect --format '{{.Id}}' "qb-$name:scan")
  want=$(awk -v n="$name" '$1 == n { print $2 }' "$ids")
  if [ -z "$want" ] || [ "$now" != "$want" ]; then
    echo "qb-$name:scan is not the image that was scanned (scanned: ${want:-none}, loaded: $now). Nothing was pushed." >&2
    exit 1
  fi
done
for name in api migrate web; do
  docker tag "qb-$name:scan" "$repo/$name:$tag"
  digest=$(docker push "$repo/$name:$tag" | tee /dev/stderr | sed -n 's/.*digest: \(sha256:[0-9a-f]*\).*/\1/p' | tail -1)
  echo "| $name | \`$repo/$name:$tag\` | \`$digest\` |"
done
