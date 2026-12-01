#!/usr/bin/env bash
#
# A build in a cell's own BuildKit (AFK-811), pushed to the cell's own Zot:
# BuildKit is scaled up for it and the agent scales it back once it has been
# idle. buildctl runs in BuildKit's own pod, reached through the cluster's
# API (kubectl exec), since BuildKit is never routed.
#
#   deploy/cell/build.sh <cell directory> <context dir> <dockerfile dir> <repository:tag> [platforms]
#
# platforms defaults to the cell's own nodes', its cell.env's CELL_PLATFORM
# (linux/arm64 unless it names another); platform-images.sh builds the
# platform images for linux/arm64,linux/amd64.
set -euo pipefail

CELL="$(cd "${1:?usage: $0 <cell directory> <context> <dockerfile dir> <repository:tag> [platforms]}" && pwd)"
CONTEXT="${2:?}"; DOCKERFILE="${3:?}"; REF="${4:?}"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$CELL/cell.env"
PLATFORMS="${5:-${CELL_PLATFORM:-linux/arm64}}"
NS="afk-cell-$CELL_NAME"
k() { kubectl --context "$CELL_KUBE_CONTEXT" -n "$NS" "$@"; }

k annotate deploy/buildkit "afk.dev-squad.com/last-used=$(date -u +%Y-%m-%dT%H:%M:%SZ)" --overwrite >/dev/null
k scale deploy/buildkit --replicas=1 >/dev/null
# A pool at zero takes a few minutes to bring a node up.
k rollout status deploy/buildkit --timeout=15m >/dev/null
POD=$(k get pod -l app=buildkit -o jsonpath='{.items[0].metadata.name}')
# buildctl runs in the BuildKit pod, where the builder's sign-in for the
# cell's Zot is mounted: BuildKit takes a registry's credentials from its
# client, and this way they never leave the cell. The context goes in as a
# tar on stdin.
# The agent scales BuildKit back to zero once it has been idle for 20
# minutes, by this stamp: keep it fresh while the build runs, however long.
stamp() { k annotate deploy/buildkit "afk.dev-squad.com/last-used=$(date -u +%Y-%m-%dT%H:%M:%SZ)" --overwrite >/dev/null; }
( while sleep 120; do stamp || true; done ) & BEAT=$!
STAGE=$(mktemp -d); trap 'kill $BEAT 2>/dev/null; rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/context" "$STAGE/dockerfile"
cp -R "$CONTEXT/." "$STAGE/context/"
cp -R "$DOCKERFILE/." "$STAGE/dockerfile/"
COPYFILE_DISABLE=1 tar -C "$STAGE" -cf - context dockerfile | k exec -i "$POD" -c buildkitd -- sh -c '
  set -e; W=$(mktemp -d); tar -x -C "$W"
  DOCKER_CONFIG=/etc/zot-builder buildctl --addr unix:///run/user/1000/buildkit/buildkitd.sock build \
    --frontend dockerfile.v0 --local context="$W/context" --local dockerfile="$W/dockerfile" \
    --opt platform="$1" --output type=image,name="$2",push=true,oci-mediatypes=true
  rm -rf "$W"' sh "$PLATFORMS" "$CELL_ZOT_HOST/$REF"
k annotate deploy/buildkit "afk.dev-squad.com/last-used=$(date -u +%Y-%m-%dT%H:%M:%SZ)" --overwrite >/dev/null
echo "✓ built $CELL_ZOT_HOST/$REF for $PLATFORMS"
