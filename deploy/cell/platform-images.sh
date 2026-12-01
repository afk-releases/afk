#!/usr/bin/env bash
#
# The platform images (AFK-811): afk's runner, the default toolchain,
# from AFK-1070 the builder cells build products' toolchains with, and from
# AFK-1124 the shell image people's terminals on the hub run in,
# built from a landed commit for arm64 and amd64 by a cell's
# BuildKit into its own Zot, then copied to the hub's Zot, where every cell's
# Zot syncs them from. The copy goes through port-forwards (zot-copy.py),
# since neither Zot's push side is routed, until AFK-638 makes it a release
# step.
#
#   deploy/cell/platform-images.sh <cell directory> [commit]   # commit defaults to main, read as below
set -euo pipefail

CELL="$(cd "${1:?usage: $0 <cell directory> [commit]}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$CELL/cell.env"
# shellcheck disable=SC1090
. "$CELL/$HUB/hub.env"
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
git -C "$AFK" merge-base --is-ancestor "$COMMIT" "$MAIN" || { echo "$COMMIT isn't on $WHERE: platform images are built only from landed commits." >&2; exit 1; }
SHORT=${COMMIT:0:12}

WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/src" && git -C "$AFK" archive "$COMMIT" | tar -x -C "$WORK/src"

"$DIR/build.sh" "$CELL" "$WORK/src" "$WORK/src/images/runner" "afk/runner:$SHORT" linux/arm64,linux/amd64
"$DIR/build.sh" "$CELL" "$WORK/src/images/default" "$WORK/src/images/default" "afk/default:$SHORT" linux/arm64,linux/amd64
"$DIR/build.sh" "$CELL" "$WORK/src" "$WORK/src/images/builder" "afk/builder:$SHORT" linux/arm64,linux/amd64
"$DIR/build.sh" "$CELL" "$WORK/src" "$WORK/src/images/shell" "afk/shell:$SHORT" linux/arm64,linux/amd64

# Through port-forwards, resumably: oras can't get a 650 MB layer through one.
for repo in afk/runner afk/default afk/builder afk/shell; do
  python3 -I "$DIR/zot-copy.py" "afk-cell-$CELL_NAME" afk "$repo" "$SHORT" "$CELL_KUBE_CONTEXT" | tail -1
done
