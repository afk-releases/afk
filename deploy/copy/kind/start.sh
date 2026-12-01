#!/bin/sh
#
# A kind copy's sample container (AFK-6948), started in the pod's Docker by
# kind.sh's rest phase, once afk has copied the commit's images into the
# pod's registry and its bundle into /work:
#
#   /kind/start <hub image> <commit> [<egress>]
#
# The container runs the commit's hub image, which carries node, git,
# python3, openssl, curl, kubectl and helm, with Docker's own CLI and buildx
# from this image, kind and a shasum from /work/bin, the packed charts in
# /work/charts and the checkout in /work/afk: what docs/INSTALL-local.md's
# What you need names. On the pod's network, so kind's API, published on
# loopback, answers it; /work is the same path to it and to the daemon, so
# up.sh's mounts into kind's node find what they name. <egress>, the
# sandbox's egress appliance, which its DNS answers every name on its
# allow-list with, is the sample's AFK_LOCAL_EGRESS: its address sits in
# kind's service range, which the sample's cell keeps its pods from.
# AFK_LOCAL_MEMORY_GIB and AFK_LOCAL_CPUS, the pod's size from its spec, size
# the sample to the pod's Docker, which reports the node's (AFK-3833).
set -eu
IMAGE=$1 SHA=$2 EGRESS=${3:-}
[ -s /work/afk.bundle ] || [ -d /work/afk/.git ] || { echo "✗ no /work/afk.bundle: afk hands the commit in before this runs" >&2; exit 1; }
docker pull -q "$IMAGE" >/dev/null
if [ "$(docker inspect -f '{{.State.Running}}' sample 2>/dev/null || true)" != true ]; then
  docker rm -f sample >/dev/null 2>&1 || true
  docker run -d --name sample --restart unless-stopped --network host --user 0 --entrypoint sleep \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v /usr/local/bin/docker:/usr/local/bin/docker:ro \
    -v /usr/local/libexec/docker/cli-plugins:/usr/local/libexec/docker/cli-plugins:ro \
    -v /work:/work \
    -e HOME=/work/home \
    -e PATH=/work/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    -e AFK_CHARTS_DIR=/work/charts \
    -e AFK_LOCAL_IMAGES_FROM=127.0.0.1:443 \
    ${EGRESS:+-e AFK_LOCAL_EGRESS="$EGRESS"} \
    ${AFK_LOCAL_MEMORY_GIB:+-e AFK_LOCAL_MEMORY_GIB="$AFK_LOCAL_MEMORY_GIB"} \
    ${AFK_LOCAL_CPUS:+-e AFK_LOCAL_CPUS="$AFK_LOCAL_CPUS"} \
    "$IMAGE" infinity >/dev/null
fi
docker exec -e SHA="$SHA" sample sh -c '
  set -e
  mkdir -p "$HOME"
  if [ ! -d /work/afk/.git ]; then
    git clone -q /work/afk.bundle /work/afk
    rm -f /work/afk.bundle
  fi
  git -C /work/afk checkout -q --detach "$SHA"
  echo "✓ /work/afk at $(git -C /work/afk rev-parse --short=12 HEAD)"
  echo "  kind $(kind version | cut -d" " -f2), docker $(docker version -f "{{.Server.Version}}"), $(docker buildx version | cut -d" " -f1-2), node $(node --version), kubectl $(kubectl version --client -o json | python3 -I -c "import json,sys; print(json.load(sys.stdin)[\"clientVersion\"][\"gitVersion\"])"), helm $(helm version --short)"
'
