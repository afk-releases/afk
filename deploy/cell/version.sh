#!/usr/bin/env bash
#
# afk-cell's version at a commit (AFK-2563), which nobody writes: 0.3.<count>,
# the count being the commits on the commit's first-parent history that touch
# the chart's directory or a shipped file's directory (Chart.yaml's
# afk.dev-squad.com/ships), leaving out tests and fixtures, which nothing
# ships (AFK-6076). The hub stamps a release the same way
# (src/lib/cells/chart-version.ts), and a test holds the two equal.
#
#   deploy/cell/version.sh [commit]   # prints "0.3.<count>"; HEAD where none is given
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
COMMIT="${1:-HEAD}"
g() { git -C "$ROOT" "$@"; }

[ "$(g rev-parse --is-shallow-repository)" = "false" ] \
  || { echo "$ROOT is a shallow clone, so afk-cell's version can't be counted: fetch its whole history (git fetch --unshallow)" >&2; exit 1; }
CHART=$(g show "$COMMIT:deploy/cell/chart/Chart.yaml")
SHIPS=$(printf '%s\n' "$CHART" | sed -n 's/^  afk\.dev-squad\.com\/ships: *//p' | tr -d "\"'")
PATHS=(deploy/cell/chart)
for f in $SHIPS; do
  d=$(dirname "$f")
  case " ${PATHS[*]} " in *" $d "*) ;; *) PATHS+=("$d") ;; esac
done
echo "0.3.$(g rev-list --first-parent --count "$COMMIT" -- "${PATHS[@]}" ':(exclude)*.test.ts' ':(exclude)*.fixture.ts')"
