#!/usr/bin/env bash
#
# The cutover's rehearsal (AFK-1939): on a hub's restored copy of the real
# board, removes the person a door sign-in made for the chart's Admin before
# their /link, with rehearsal-unperson.sql, run in afk-pg's primary as its
# local superuser. Laurence runs it, as one command, once every tab of the
# hub is closed, since a tab still open signs in again and makes the person
# again.
#
#   deploy/hub/rehearsal-unperson.sh <hub directory>
#
# The Admin's subject is the hub directory's values.yaml `admins` entry,
# which must be exactly one. It prints psql's row counts and the counts it
# leaves, never a row's content, and ends with one RESULT line.
#
# It refuses unless:
#   - afk-pg archives to a `<name>-rehearsal-<n>` folder, which only a
#     rehearsal's copy does, so it never touches the real board;
#   - afk-pg is a primary;
#   - exactly one door-made person matches, holding nothing but its sign-in
#     (the SQL's own refusals).
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory>}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
k() { kubectl --context "$CTX" -n afk "$@"; }

result="failed (see the line above)"
trap 'echo "RESULT $result"' EXIT

subjects="$(awk '/^admins:/{on=1; next} on && /^[^ ]/{on=0} on && /subject:/{print $2}' "$INST/values.yaml")"
[ "$(printf '%s\n' "$subjects" | grep -c .)" = 1 ] || { echo "✗ $INST/values.yaml names $(printf '%s\n' "$subjects" | grep -c .) admin subjects, not one" >&2; exit 1; }
SUBJECT="$subjects"
[[ "$SUBJECT" =~ ^[A-Za-z0-9-]{8,64}$ ]] || { echo "✗ the admin subject isn't an id" >&2; exit 1; }

# Only a rehearsal's copy archives to a devsquad-hub-rehearsal-N folder.
archive="$(k get cluster afk-pg -o jsonpath='{.spec.plugins[?(@.isWALArchiver==true)].parameters.serverName}')"
[[ "$archive" =~ ^[a-z0-9-]+-rehearsal-[0-9]+$ ]] \
  || { echo "✗ afk-pg archives to '${archive:-nothing}', not a rehearsal's folder: this is no rehearsal copy" >&2; exit 1; }

primary="$(k get cluster afk-pg -o jsonpath='{.status.currentPrimary}')"
[ -n "$primary" ] || { echo "✗ afk-pg has no primary" >&2; exit 1; }
psql() { k exec -i "$primary" -c postgres -- psql -X -v ON_ERROR_STOP=1 -d afk "$@"; }
[ "$(psql -At -c 'SELECT pg_is_in_recovery()')" = f ] || { echo "✗ afk-pg is still a replica" >&2; exit 1; }

# psql prints each statement's tag (DELETE 1) and the closing counts: nothing else.
psql -v subject="$SUBJECT" < "$DIR/rehearsal-unperson.sql"
result="passed: the door-made person is gone; open /link next"
