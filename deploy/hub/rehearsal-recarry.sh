#!/usr/bin/env bash
#
# The cutover's rehearsal (AFK-1939): on a hub's restored copy of the real
# board, puts the rehearsal Do's CLI id back (rehearsal-recarry.sql, in
# afk-pg's primary as its local superuser), then carries that one session's
# transcript from the M5 into the hub (scripts/carry-transcripts.mts, as the
# switch does for every resting session). Laurence runs it, on the M5, from
# the workspace that holds afk's and afk-deploy's checkouts.
#
#   afk/deploy/hub/rehearsal-recarry.sh <hub directory> <session id> <cli session id>
#
# The M5's store is AFK_CARRY_FROM_DB (default the M5 board's,
# postgres://afk@127.0.0.1:5442/afk), its password AFK_PG_PASSWORD_FILE
# (default ~/.afk/secrets/afk-pg.password). It prints counts and session ids
# only, and ends with one RESULT line: passed only where the hub kept exactly
# one transcript.
#
# It refuses unless:
#   - afk-pg archives to a `<name>-rehearsal-<n>` folder, which only a
#     rehearsal's copy does, so it never touches the real board;
#   - afk-pg is a primary;
#   - the copy holds that session with no CLI id, or with this one (the SQL's
#     refusal), so a re-run after a failed carry goes through.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory> <session id> <cli session id>}" && pwd)"
SESSION="${2:?the session id of the rehearsal Do}"
CLI="${3:?the CLI session id it rested in}"
DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$DIR/../.." && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
k() { kubectl --context "$CTX" -n afk "$@"; }

result="failed (see the line above)"
trap 'echo "RESULT $result"' EXIT

[[ "$SESSION" =~ ^[0-9a-f-]{36}$ && "$CLI" =~ ^[0-9a-f-]{36}$ ]] || { echo "✗ the session and CLI session are ids" >&2; exit 1; }

# Only a rehearsal's copy archives to a devsquad-hub-rehearsal-N folder.
archive="$(k get cluster afk-pg -o jsonpath='{.spec.plugins[?(@.isWALArchiver==true)].parameters.serverName}')"
[[ "$archive" =~ ^[a-z0-9-]+-rehearsal-[0-9]+$ ]] \
  || { echo "✗ afk-pg archives to '${archive:-nothing}', not a rehearsal's folder: this is no rehearsal copy" >&2; exit 1; }

primary="$(k get cluster afk-pg -o jsonpath='{.status.currentPrimary}')"
[ -n "$primary" ] || { echo "✗ afk-pg has no primary" >&2; exit 1; }
psql() { k exec -i "$primary" -c postgres -- psql -X -v ON_ERROR_STOP=1 -d afk "$@"; }
[ "$(psql -At -c 'SELECT pg_is_in_recovery()')" = f ] || { echo "✗ afk-pg is still a replica" >&2; exit 1; }

# psql prints each statement's tag and the closing count: nothing else.
psql -v session="$SESSION" -v cli="$CLI" < "$DIR/rehearsal-recarry.sql"

# The carry, for that one session: the M5's store to the hub's server pod.
log="$(mktemp)"
trap 'rm -f "$log"; echo "RESULT $result"' EXIT
(cd "$REPO" && HARNESS_DB="${AFK_CARRY_FROM_DB:-postgres://afk@127.0.0.1:5442/afk}" \
  AFK_PG_PASSWORD_FILE="${AFK_PG_PASSWORD_FILE:-$HOME/.afk/secrets/afk-pg.password}" \
  npx tsx scripts/carry-transcripts.mts export --session "$SESSION") \
  | k exec -i deploy/afk-hub -- node seed/carry-transcripts.mjs import 2>"$log" || true
# The import's report is read only once the pipeline has ended, so one run
# decides: no process substitution racing the read (macOS's bash 3.2 doesn't
# wait for one).
cat "$log" >&2
grep -q "kept 1 transcript," "$log" || { result="failed: the hub didn't keep the transcript (see its line above)"; exit 1; }
result="passed: session $SESSION's transcript kept on the hub; Start it on the copy next"
