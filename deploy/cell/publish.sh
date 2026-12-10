#!/usr/bin/env bash
#
# Publish the packaged afk-cell chart to a hub's Zot (AFK-811), where its
# cells' Zots sync it from on their next upgrade. Zot's push side is never
# routed, so this goes through `kubectl port-forward`, as deploy/hub/image.sh
# does, until AFK-638 makes it a release step. Then name the version and the
# sha256 package.sh printed in the hub's values (cells.chart), with the
# agent's image it stamped (cells.chart.agentImage, which the hub's Zot must
# hold as afk/agent, AFK-7337), and install the hub: every cell whose agent
# stamps upgrades itself to it.
#
#   deploy/cell/publish.sh <hub directory>   # after AFK_AGENT_IMAGE=… package.sh, from a landed commit
#
# Where AFK_CELL_CHART names a package a release built, as the local sample
# names one afk published (AFK-12421), that package is published at its own
# version, as cell/install.sh installs it, since version.sh counts a public
# checkout's shorter history differently.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory>}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
if [ -n "${AFK_CELL_CHART:-}" ]; then
  TGZ=$AFK_CELL_CHART
  VERSION=$(tar -xzOf "$TGZ" afk-cell/Chart.yaml | sed -n 's/^version: *//p')
else
  VERSION=$("$DIR/version.sh")
  TGZ="$DIR/dist/afk-cell-$VERSION.tgz"
fi
[ -f "$TGZ" ] || { echo "no $TGZ: run deploy/cell/package.sh first" >&2; exit 1; }

PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
kubectl --context "$AFK_KUBE_CONTEXT" -n afk port-forward svc/zot "$PORT:443" >/dev/null 2>&1 & PF=$!
trap 'kill $PF 2>/dev/null' EXIT
for _ in $(seq 1 30); do case "$(curl -sk -o /dev/null -w '%{http_code}' "https://127.0.0.1:$PORT/v2/" || true)" in [1-4][0-9][0-9]) break ;; esac; sleep 1; done
helm push "$TGZ" "oci://127.0.0.1:$PORT/afk/charts" --insecure-skip-tls-verify >/dev/null
echo "afk/charts/afk-cell:$VERSION  sha256:$(shasum -a 256 "$TGZ" | cut -d' ' -f1)"
