#!/usr/bin/env bash
#
# The hub's images (AFK-810), built from a landed commit and pushed to the
# hub's own Zot, until AFK-638's release train builds it in Dev Squad's
# cell: `afk/hub` (the server, with the fixture's seed beside it), from
# images/hub/Dockerfile, for linux/arm64, on this Mac's Docker.
#
#   deploy/hub/image.sh <hub directory> [commit]    # commit defaults to main, read as below
#
# Zot is never routed, so the push goes through `kubectl port-forward`, which
# only an identity the cluster's Entra RBAC admits can open. It prints the
# digest for the values file; record them, with the commit, in "Dev Squad's
# AFK".
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory> [commit]}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
AFK="$(git -C "$DIR" rev-parse --show-toplevel)"
# Main, read in the afk checkout this script came from rather than wherever it
# is run: at AFK_REMOTE where that is set; else the checkout's own record of
# main as afk last sent it, refs/afk/main, which a hub terminal's checkout
# keeps; else origin's main, as a clone of the git of record has it.
if [ -n "${AFK_REMOTE:-}" ]; then
  git -C "$AFK" fetch -q "$AFK_REMOTE" main
  MAIN=$(git -C "$AFK" rev-parse FETCH_HEAD) WHERE="main at $AFK_REMOTE"
elif git -C "$AFK" rev-parse --verify -q refs/afk/main >/dev/null; then
  MAIN=$(git -C "$AFK" rev-parse refs/afk/main) WHERE="main as afk last sent it (refs/afk/main)"
else
  git -C "$AFK" fetch -q origin main
  MAIN=$(git -C "$AFK" rev-parse FETCH_HEAD) WHERE="main at origin"
fi
COMMIT=$(git -C "$AFK" rev-parse "${2:-$MAIN}^{commit}")
git -C "$AFK" merge-base --is-ancestor "$COMMIT" "$MAIN" || { echo "$COMMIT isn't on $WHERE: hub images are built only from landed commits." >&2; exit 1; }
SHORT=${COMMIT:0:12}

WORK=$(mktemp -d); PF=""
cleanup() { [ -n "$PF" ] && kill "$PF" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT
mkdir -p "$WORK/src" && git -C "$AFK" archive "$COMMIT" | tar -x -C "$WORK/src"

for target in hub; do
  repo=afk/hub
  docker buildx build --platform linux/arm64 -f "$WORK/src/images/hub/Dockerfile" \
    --build-arg AFK_BUILD_VERSION="$SHORT" --build-arg AFK_BUILD_COMMIT="$COMMIT" --build-arg AFK_APT_DAY="$(date -u +%F)" --target "$target" \
    --output "type=oci,dest=$WORK/$target,tar=false,name=$repo:$SHORT" "$WORK/src"
done

PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
kubectl --context "$CTX" -n afk port-forward svc/zot "$PORT:443" >/dev/null 2>&1 & PF=$!
for _ in $(seq 1 30); do case "$(curl -sk -o /dev/null -w '%{http_code}' "https://127.0.0.1:$PORT/v2/" || true)" in [1-4][0-9][0-9]) break ;; esac; sleep 1; done

# Resumably, in chunks over fresh port-forwards (deploy/cell/zot-copy.py): a
# port-forward drops long streams, and on 14 Oct no push of a 650 MB layer got
# through one.
for target in hub; do
  repo=afk/hub
  python3 -I "$DIR/../cell/zot-copy.py" "layout:$WORK/$target" afk "$repo" "$SHORT" "$CTX" | tail -1
  digest=$(oras resolve --insecure "127.0.0.1:$PORT/$repo:$SHORT")
  echo "$repo:$SHORT  $digest"
done
