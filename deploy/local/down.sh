#!/usr/bin/env bash
#
# The local sample, taken away (AFK-1427): the kind cluster with every
# volume in it, the BuildKit container images.sh built in and its cache, the
# images both pulled, Tailscale Serve's settings for it (AFK-8589), the swap
# up.sh gave Docker's VM (AFK-13822), and deploy/local/.state. What it can't
# reach is said at the end: the CA you trusted, and a Colima profile you
# made for it.
#
#   deploy/local/down.sh
set -euo pipefail

LOCAL="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tailnet.sh
. "$LOCAL/tailnet.sh"
CLUSTER=afk-local

# A sample served on the tailnet (AFK-8589) comes off it first.
tailnet_off

if kind get clusters 2>/dev/null | grep -x "$CLUSTER" >/dev/null; then
  kind delete cluster --name "$CLUSTER"
fi
if docker buildx inspect afk-local >/dev/null 2>&1; then
  docker buildx rm --force afk-local
fi
# The swap up.sh gave Docker's VM (AFK-13822), off, and the volume behind it,
# by the node's image while it is still here.
if docker volume inspect afk-local-swap >/dev/null 2>&1; then
  node_image=$(docker images --format '{{.Repository}} {{.ID}}' | awk '$1 == "kindest/node" && !n { print $2; n = 1 }')
  if [ -n "$node_image" ] && docker run --rm --privileged -v /dev:/dev -v afk-local-swap:/swap --entrypoint bash "$node_image" -c '
      if dmsetup info afk-local-swap >/dev/null 2>&1; then
        swapoff /dev/mapper/afk-local-swap 2>/dev/null || true
        dmsetup remove afk-local-swap
      fi
      losetup --list --noheadings -O NAME -j /swap/swap | while read -r l; do losetup -d "$l"; done' \
    && docker volume rm afk-local-swap >/dev/null; then
    echo "✓ removed the VM's swap"
  else
    echo "kept the VM's swap: it goes at the VM's next boot, and docker volume rm afk-local-swap then removes its file"
  fi
fi
# The node's image and BuildKit's, if nothing else uses them.
# By id: the node's is pulled by digest, so it has no tag.
docker images --format '{{.Repository}} {{.ID}}' | awk '$1 == "kindest/node" || $1 == "moby/buildkit" { print $1, $2 }' | sort -u |
  while read -r repo id; do
    docker rmi "$id" >/dev/null 2>&1 && echo "✓ removed $repo ($id)" || echo "kept $repo ($id): something else uses it"
  done
rm -rf "$LOCAL/.state"

echo "✓ the cluster, its volumes, the builder and .state are gone. Left for you:"
echo "  - the sample's CA, if you trusted it (docs/INSTALL-local.md, Teardown, says how to remove it);"
echo "  - a Colima profile you made for it: colima delete -p afk-local --data --force"
