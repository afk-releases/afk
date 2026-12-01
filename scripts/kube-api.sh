#!/bin/sh
# kube-api.sh <dir>: what the `kube` check's tests run a real API server
# from (AFK-7448), fetched into <dir>/<arch> (amd64 or arm64), never /work,
# and fetched only where that directory doesn't already hold these pins, as
# `kube-bins` kept them for `kube`: kube-apiserver at the
# Kubernetes minor the cells run (afk-deploy's kubernetes_version, 1.36) and
# its stable patch, etcd at the version that Kubernetes release pins
# (build/dependencies.yaml), and agent-sandbox's release manifest, whose CRDs
# the tests install, at the version cluster-base installs in every cell.
# It fetches helm too, through scripts/helm-bin.sh into <dir>/bin, for the
# tests that apply what the cell chart renders (AFK-8937).
#
# Each binary is pinned by its sha256 for both of the checks' architectures,
# since a check pod falls back to the cell's arm64 pool. The manifest's
# version is read from deploy/cluster-base/install.sh and its sha256 from
# deploy/integration/chart/values.yaml, which pins the same file
# (scripts/check-fetch.test.ts holds the two versions together), so a move
# of the version without its digest fails here at once.
set -eu

dir=${1:?usage: kube-api.sh <dir>}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)

KUBE_VERSION=v1.36.6
SERVER_SHA256_amd64=88619f24329ace76d9c2f7c2fbdd5a8a28831e711df403d7aaca93ece51254fb
SERVER_SHA256_arm64=aeed0f326a674e8dbd23852b48865dbbc4b7b165cd8e4e860f8b40052b13d728
ETCD_VERSION=v3.6.8
ETCD_SHA256_amd64=cf9cfe91a4856cb90eed9c99e6aee4b708db2c7888b88a6f116281f04b0ea693
ETCD_SHA256_arm64=438f56a700d17ce761510a3e63e6fa5c1d587b2dd4d7a22c179c09a649366760

case "$(uname -m)" in
  x86_64 | amd64) arch=amd64; api_sha=$SERVER_SHA256_amd64; etcd_sha=$ETCD_SHA256_amd64 ;;
  aarch64 | arm64) arch=arm64; api_sha=$SERVER_SHA256_arm64; etcd_sha=$ETCD_SHA256_arm64 ;;
  *) echo "kube-api: no kube-apiserver pinned for $(uname -m)" >&2; exit 1 ;;
esac

sandbox_version=$(sed -n 's/^AGENT_SANDBOX_VERSION=\([^ #]*\).*/\1/p' "$root/deploy/cluster-base/install.sh")
sandbox_sha=$(awk '/^agentSandbox:/ { in_it = 1; next } /^[^ #]/ { in_it = 0 } in_it && $1 == "sha256:" { print $2 }' "$root/deploy/integration/chart/values.yaml")
[ -n "$sandbox_version" ] || { echo "kube-api: deploy/cluster-base/install.sh names no AGENT_SANDBOX_VERSION" >&2; exit 1; }
[ -n "$sandbox_sha" ] || { echo "kube-api: deploy/integration/chart/values.yaml pins no agentSandbox.sha256" >&2; exit 1; }

helm_dir=$dir
pins="kube-apiserver $KUBE_VERSION $api_sha, etcd $ETCD_VERSION $etcd_sha, agent-sandbox $sandbox_version $sandbox_sha"
dir="$dir/$arch"
if [ "$(cat "$dir/pins" 2>/dev/null)" = "$pins" ]; then
  echo "kube-api: $dir already holds kube-apiserver $KUBE_VERSION, etcd $ETCD_VERSION and agent-sandbox $sandbox_version"
  exec sh "$here/helm-bin.sh" "$helm_dir"
fi
rm -rf "$dir"
mkdir -p "$dir"
fetch() { sh "$here/check-fetch.sh" "$@"; }
fetch "https://dl.k8s.io/release/$KUBE_VERSION/bin/linux/$arch/kube-apiserver" "$dir/kube-apiserver" "$api_sha"
chmod +x "$dir/kube-apiserver"
fetch "https://github.com/etcd-io/etcd/releases/download/$ETCD_VERSION/etcd-$ETCD_VERSION-linux-$arch.tar.gz" "$dir/etcd.tar.gz" "$etcd_sha"
tar -xzf "$dir/etcd.tar.gz" -C "$dir" --strip-components=1 "etcd-$ETCD_VERSION-linux-$arch/etcd"
rm -f "$dir/etcd.tar.gz"
fetch "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/$sandbox_version/sandbox-with-extensions.yaml" "$dir/sandbox-with-extensions.yaml" "$sandbox_sha"
# Written last, so a fetch cut off part way is fetched again.
echo "$pins" > "$dir/pins"
echo "kube-api: kube-apiserver $KUBE_VERSION, etcd $ETCD_VERSION and agent-sandbox $sandbox_version for $arch in $dir"
sh "$here/helm-bin.sh" "$helm_dir"
