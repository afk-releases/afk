#!/usr/bin/env bash
#
# The afk-cell chart as one package (AFK-811), into deploy/cell/dist, at the
# version version.sh counts for HEAD (AFK-2563), stamped into its Chart.yaml
# and values. Prints the version and the package's sha256, which the hub
# names (its values' cells.chart) and a cell's agent checks before it
# upgrades to it.
#
# The chart runs the agent from its own release image alone (AFK-4677,
# AFK-7337): AFK_AGENT_IMAGE, `afk/agent:<tag>@sha256:<hex>`, is stamped
# into its values' agentImage, as a release's packaging agent stamps it.
# Without it the package renders only the fence and a take-down
# (cell.env's CELL_DOWN), and its cell part fails to render.
#
#   AFK_AGENT_IMAGE=afk/agent:<tag>@sha256:<hex> deploy/cell/package.sh   # prints "<version> sha256:<hex>"
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT

VERSION=$("$DIR/version.sh")
# The version is HEAD's: uncommitted changes to the chart would ship under it.
if [ -n "$(git -C "$ROOT" status --porcelain -- deploy/cell/chart cell-agent)" ]; then
  echo "warning: the chart's sources have uncommitted changes, packaged as afk-cell $VERSION" >&2
fi
cp -R "$DIR/chart" "$WORK/afk-cell"
if [ -n "${AFK_AGENT_IMAGE:-}" ]; then
  [[ "$AFK_AGENT_IMAGE" =~ ^afk/[a-z0-9][a-z0-9._-]{0,62}:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[0-9a-f]{64}$ ]] \
    || { echo "AFK_AGENT_IMAGE is afk/<image>:<tag>@sha256:<hex>, not $AFK_AGENT_IMAGE" >&2; exit 1; }
  [ "$(grep -c '^agentImage: ""$' "$WORK/afk-cell/values.yaml")" = 1 ] || { echo "the chart's values hold no one empty agentImage line to stamp" >&2; exit 1; }
  sed -i.bak "s|^agentImage: \"\"\$|agentImage: \"$AFK_AGENT_IMAGE\"|" "$WORK/afk-cell/values.yaml" && rm "$WORK/afk-cell/values.yaml.bak"
fi
# The version a cell reports is the chart's own.
sed -i.bak "s/^version: .*/version: $VERSION/" "$WORK/afk-cell/Chart.yaml" && rm "$WORK/afk-cell/Chart.yaml.bak"
sed -i.bak "s/^  version: .*/  version: $VERSION/" "$WORK/afk-cell/values.yaml" && rm "$WORK/afk-cell/values.yaml.bak"
# The same chart packs to the same bytes (AFK-11392): helm writes each file's
# modification time into the package, and the copy above stamped them now, so
# up.sh handed afk-hub a new digest and rolled it on every run. Each file, and
# helm's SOURCE_DATE_EPOCH, takes the time of the last commit that touched the
# chart, never HEAD's, which moves on commits that leave the chart alone.
EPOCH=$(git -C "$ROOT" log -1 --format=%ct -- deploy/cell/chart 2>/dev/null || true)
STAMP=$(TZ=UTC git -C "$ROOT" log -1 --format=%cd --date=format-local:%Y%m%d%H%M.%S -- deploy/cell/chart 2>/dev/null || true)
[ -n "$EPOCH" ] || { EPOCH=315532800; STAMP=198001010000.00; }
find "$WORK/afk-cell" -exec env TZ=UTC touch -t "$STAMP" {} +
mkdir -p "$DIR/dist"
SOURCE_DATE_EPOCH=$EPOCH helm package "$WORK/afk-cell" --destination "$DIR/dist" >/dev/null
TGZ="$DIR/dist/afk-cell-$VERSION.tgz"
echo "$VERSION sha256:$(shasum -a 256 "$TGZ" | cut -d' ' -f1)"
