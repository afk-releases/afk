#!/usr/bin/env bash
#
# The cutover's gap (AFK-815): after the M5's board stops behind its moved
# mark (scripts/switch-off-m5.mts) and before the hub serves as the real
# board, no board exists to deliver `hub`. So three runs of install.sh are
# the user's own, from a clone of the installation made before the stop:
# the promote, the first boot and the final boot. install.sh runs this for
# them, with AFK_SWITCH=1, in place of refusing a by-hand apply
# (../delivery.sh, refuse_direct), before anything changes:
#
#   helm template … --show-only templates/postgres.yaml \
#     | deploy/hub/switch-gap.sh <kube context> <installation hub/ directory> <afk checkout>
#
# It lets the run through only where all of these hold, and otherwise exits 4
# naming what stands:
#   - the installation's clone is clean and its HEAD is on its main, as
#     fetched before the stop (origin/main);
#   - afk's checkout is clean and at the commit the installation pins;
#   - the live afk-hub is not yet the real board (AFK_REAL_BOARD true), so
#     once the final boot is in, the hub delivers itself again;
#   - the values promote afk-pg (the chart's afk.dev/hub annotation), and
#     afk-pg holds the moved mark naming that hub: the M5 has stopped for
#     good, and its last write has reached the hub.
# The promote's own terms (FINAL LSN reached) stay promote-guard.sh's,
# which install.sh runs next.
set -euo pipefail

CTX="${1:?usage: $0 <kube context> <installation hub/ directory> <afk checkout>, with afk-pg as the chart renders it on stdin}"
INST="${2:?usage: the installation hub/ directory}"
AFK="${3:?usage: the afk checkout}"
k() { kubectl --context "$CTX" -n afk "$@"; }
refuse() {
  echo "Refused: AFK_SWITCH lets a by-hand apply through only in the cutover's gap (AFK-815), and $*" >&2
  exit 4
}

RENDER=$(cat)

ROOT=$(git -C "$INST" rev-parse --show-toplevel 2>/dev/null) || refuse "$INST is in no git clone"
[ -z "$(git -C "$ROOT" status --porcelain)" ] || refuse "the clone at $ROOT has changes of its own: run only what main holds"
git -C "$ROOT" rev-parse -q --verify origin/main >/dev/null || refuse "the clone at $ROOT has no origin/main, fetched before the stop"
git -C "$ROOT" merge-base --is-ancestor HEAD origin/main || refuse "the clone's HEAD, $(git -C "$ROOT" rev-parse --short HEAD), isn't on its main"
PIN=$(tr -d '[:space:]' < "$ROOT/afk.commit" 2>/dev/null) || refuse "the clone pins no afk.commit"
[ -z "$(git -C "$AFK" status --porcelain)" ] || refuse "afk's checkout at $AFK has changes of its own"
[ "$(git -C "$AFK" rev-parse HEAD)" = "$PIN" ] || refuse "afk's checkout is at $(git -C "$AFK" rev-parse --short HEAD), not the ${PIN:0:12} the clone pins: run ./afk.sh before the stop"

real=$(k get deploy afk-hub -o jsonpath='{.spec.template.spec.containers[?(@.name=="afk")].env[?(@.name=="AFK_REAL_BOARD")].value}' --ignore-not-found)
[ "$real" != true ] || refuse "afk-hub already runs as the real board: from here the hub delivers itself"

HUB=$(printf '%s\n' "$RENDER" | awk '!done && $1 == "afk.dev/hub:" { v = $2; gsub(/"/, "", v); print v; done = 1 }')
[ -n "$HUB" ] || refuse "these values don't promote afk-pg's replica of the M5 (postgres.recovery on, replica false)"
[ -n "$(k get cluster afk-pg -o name --ignore-not-found)" ] || refuse "there is no afk-pg to read the moved mark from"
primary=$(k get cluster afk-pg -o jsonpath='{.status.currentPrimary}')
db=$(k get cluster afk-pg -o jsonpath='{.spec.bootstrap.recovery.database}')
[ -n "$primary" ] || refuse "afk-pg has no primary to read"
[[ "$db" =~ ^[a-z_][a-z0-9_]*$ ]] || refuse "afk-pg's database is '${db}'"
psql() { k exec -i "$primary" -c postgres -- psql -X -At -v ON_ERROR_STOP=1 -d "$db" -c "$1"; }
[ "$(psql "SELECT to_regclass('board_moved') IS NOT NULL")" = t ] || refuse "afk-pg holds no board_moved table, so the M5 hasn't stopped behind its mark"
mark=$(psql 'SELECT hub FROM board_moved')
[ -n "$mark" ] || refuse "afk-pg holds no moved mark, so the M5 hasn't stopped behind it"
[ "$mark" = "$HUB" ] || refuse "afk-pg's moved mark names $mark, not this hub ($HUB)"
echo "✓ the cutover's gap: the M5 stopped behind its mark naming $HUB, the hub isn't the real board yet, and this run is $(git -C "$ROOT" rev-parse --short HEAD) on main with afk at ${PIN:0:12}"
