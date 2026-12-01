#!/usr/bin/env bash
#
# The local sample, stopped and kept (AFK-2632): its kind node and its
# BuildKit container stop, and every volume, image and .state stays.
# deploy/local/up.sh --start brings it back as it ran; deploy/local/down.sh
# takes it all away. A Colima profile made for the sample keeps running:
# stop it yourself to give its memory back (docs/INSTALL-local.md, Stopping
# and starting). A sample served on the tailnet (AFK-8589) comes off it, and
# up.sh --start serves it again.
#
#   deploy/local/stop.sh
set -euo pipefail

LOCAL="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=tailnet.sh
. "$LOCAL/tailnet.sh"
CLUSTER=afk-local
NODE=$CLUSTER-control-plane

docker info >/dev/null 2>&1 || { echo "Docker isn't answering: is the sample's VM running?" >&2; exit 1; }
kind get clusters 2>/dev/null | grep -x "$CLUSTER" >/dev/null || { echo "there's no sample here to stop" >&2; exit 1; }

# The node's systemd stops its units in order, so Postgres and OpenBao shut
# down cleanly; two minutes before Docker kills what's left. A stopped
# container stays stopped when Docker or its VM starts again, until up.sh
# starts it.
if [ "$(docker inspect -f '{{.State.Running}}' "$NODE")" = true ]; then
  docker stop -t 120 "$NODE" >/dev/null
fi
echo "✓ stopped $NODE"
tailnet_off
# images.sh's builder, if it's running: buildx names its container after it.
for c in $(docker ps -q --filter name=buildx_buildkit_afk-local); do
  docker stop "$c" >/dev/null && echo "✓ stopped the afk-local builder"
done
echo "✓ the sample is stopped, and keeps everything. deploy/local/up.sh --start brings it back."
