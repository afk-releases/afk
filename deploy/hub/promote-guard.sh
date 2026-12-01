#!/usr/bin/env bash
#
# The switch's promote guard (AFK-3355): refuses a `hub` delivery that
# promotes afk-pg's replica of the M5 (postgres.recovery.replica false)
# until the replica holds everything the M5 wrote. install.sh runs it, in
# both modes, before it changes anything:
#
#   helm template … --show-only templates/postgres.yaml | deploy/hub/promote-guard.sh <kube context>
#
# The render says what the delivery asks for: the chart annotates the
# Cluster with the promote's terms (afk.dev/final-lsn, afk.dev/hub) only
# where recovery is on and replica false. The live Cluster says whether
# that is a promote: one that is still a replica. Then it reads the replica
# as rehearsal-inert.sh does, by psql in afk-pg's designated primary as its
# local superuser, since no role of the hub's signs in to a replica and the
# server is at 0 by then. It passes only where:
#   - the replica has replayed to the FINAL LSN that the M5's switch command
#     (scripts/switch-off-m5.mts) printed, given as postgres.recovery.finalLsn;
#   - it holds the moved mark (board_moved), the M5 store's last write;
#   - the mark names this hub, by its AFK_URL origin.
# Promotion can't be undone, so each refusal names what stands, and the
# replay LSN reached. A rehearsal's copy (AFK-1939), which archives to a
# `<name>-rehearsal-<n>` folder, follows an M5 that never stopped, so no mark
# exists for it: it passes, saying so.
set -euo pipefail

CTX="${1:?usage: $0 <kube context>, with afk-pg as the chart renders it on stdin}"
k() { kubectl --context "$CTX" -n afk "$@"; }
refuse() { echo "✗ afk-pg is not promoted: $*" >&2; exit 1; }

RENDER=$(cat)
# Nothing here pipes the render into a reader that stops at its first match:
# under pipefail, printf's next write would die of SIGPIPE and the pipeline
# fail as though nothing matched. So each awk reads the render to the end,
# and whether a promote is asked for is a pattern match, with no pipe.
annotation() { printf '%s\n' "$RENDER" | awk -v key="$1" '!done && $1 == key":" { v = $2; gsub(/"/, "", v); print v; done = 1 }'; }
[[ $'\n'"$RENDER" == *$'\n    afk.dev/final-lsn:'* ]] || exit 0
LSN=$(annotation afk.dev/final-lsn)
HUB=$(annotation afk.dev/hub)
ARCHIVE=$(printf '%s\n' "$RENDER" | awk '/isWALArchiver: true/ { w = 1 } w && !done && $1 == "serverName:" { print $2; done = 1 }')

live=$(k get cluster afk-pg -o jsonpath='{.spec.replica.enabled}' --ignore-not-found)
# A rehearsal's copy by the live replica's archive folder, as rehearsal-inert.sh
# reads it, and the render's too: values renaming the folder pass nothing.
rehearsal='^[a-z0-9-]+-rehearsal-[0-9]+$'
if [ "$live" = true ] && [[ "$ARCHIVE" =~ $rehearsal ]]; then
  archiving=$(k get cluster afk-pg -o jsonpath='{.spec.plugins[?(@.isWALArchiver==true)].parameters.serverName}')
  if [[ "$archiving" =~ $rehearsal ]]; then
    echo "⚠ afk-pg archives to $archiving, a rehearsal's folder: it is promoted without the M5's moved mark, which only the switch writes"
    exit 0
  fi
fi
[ -n "$(k get cluster afk-pg -o name --ignore-not-found)" ] \
  || refuse "there is no afk-pg to read. Make the replica first (replica true), then promote it once it holds the M5's moved mark"
# Already promoted: a later delivery keeps the values set, and has nothing to
# hold, whatever finalLsn says, since a store promoted at its making (the
# fixture board's, from the rehearsal's put-back) never had one.
[ "$live" = true ] || exit 0
[[ "$LSN" =~ ^[0-9A-Fa-f]{1,8}/[0-9A-Fa-f]{1,8}$ ]] \
  || refuse "postgres.recovery.finalLsn is '${LSN}', not the FINAL LSN the M5's switch command printed"

primary=$(k get cluster afk-pg -o jsonpath='{.status.currentPrimary}')
db=$(k get cluster afk-pg -o jsonpath='{.spec.bootstrap.recovery.database}')
[ -n "$primary" ] || refuse "the replica has no designated primary to read"
[[ "$db" =~ ^[a-z_][a-z0-9_]*$ ]] || refuse "the replica's database is '${db}'"
psql() { k exec -i "$primary" -c postgres -- psql -X -At -v ON_ERROR_STOP=1 -d "$db" -c "$1"; }

[ "$(psql 'SELECT pg_is_in_recovery()')" = t ] || refuse "$primary is not in recovery, though afk-pg is a replica cluster"
replayed=$(psql 'SELECT pg_last_wal_replay_lsn()')
[ "$(psql "SELECT pg_last_wal_replay_lsn() >= '$LSN'::pg_lsn")" = t ] \
  || refuse "the replica has replayed to ${replayed:-nothing}, short of the M5's FINAL LSN $LSN. Wait for the archive's last segment, then deliver again"
[ "$(psql "SELECT to_regclass('board_moved') IS NOT NULL")" = t ] \
  || refuse "the replica, at $replayed, has no board_moved table, so holds no moved mark: run the M5's switch command first"
mark=$(psql 'SELECT hub FROM board_moved')
[ -n "$mark" ] || refuse "the replica, at $replayed, holds no moved mark: run the M5's switch command first"
[ "$mark" = "$HUB" ] || refuse "the replica's moved mark names $mark, not this hub ($HUB)"
echo "✓ afk-pg may be promoted: the replica has replayed to $replayed, past the M5's FINAL LSN $LSN, and holds the moved mark naming $HUB"
