#!/bin/sh
# helm-bin.sh <dir>: the helm the `charts` check's tests render afk's charts
# with (AFK-6789), fetched into <dir>/bin, never /work, and fetched only where
# that directory doesn't already hold this pin for this machine. The check
# runs it into pod `quick`'s own /cache, which starts empty, so it fetches on
# every run. scripts/kube-api.sh runs it too, into /cache/kube-api, which
# `kube-bins` keeps for `kube` (AFK-8937).
#
# The version is the one images/hub/Dockerfile installs, the helm the hub
# delivers with (scripts/check-fetch.test.ts holds the two together). Each
# tarball is pinned by its sha256 for both of the checks' architectures, since
# a `quick` pod can fall back to the cell's arm64 pool.
set -eu

dir=${1:?usage: helm-bin.sh <dir>}
here=$(cd "$(dirname "$0")" && pwd)

HELM_VERSION=v4.3.3
HELM_SHA256_amd64=6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656
HELM_SHA256_arm64=4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637

case "$(uname -m)" in
  x86_64 | amd64) arch=amd64; sha=$HELM_SHA256_amd64 ;;
  aarch64 | arm64) arch=arm64; sha=$HELM_SHA256_arm64 ;;
  *) echo "helm-bin: no helm pinned for $(uname -m)" >&2; exit 1 ;;
esac

pin="helm $HELM_VERSION linux-$arch $sha"
dir="$dir/bin"
if [ "$(cat "$dir/pin" 2>/dev/null)" = "$pin" ]; then
  echo "helm-bin: $dir already holds helm $HELM_VERSION for $arch"
  exit 0
fi
rm -rf "$dir"
mkdir -p "$dir"
sh "$here/check-fetch.sh" "https://get.helm.sh/helm-$HELM_VERSION-linux-$arch.tar.gz" "$dir/helm.tar.gz" "$sha"
tar -xzf "$dir/helm.tar.gz" -C "$dir" --strip-components=1 "linux-$arch/helm"
rm -f "$dir/helm.tar.gz"
# Written last, so a fetch cut off part way is fetched again.
echo "$pin" > "$dir/pin"
echo "helm-bin: helm $HELM_VERSION for $arch in $dir"
