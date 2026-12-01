#!/usr/bin/env bash
#
# The cutover's rehearsal (AFK-1939): makes a hub's restored copy of the real
# board inert before its server boots, with rehearsal-inert.sql, run in
# afk-pg's primary as its local superuser.
#
#   deploy/hub/rehearsal-inert.sh <hub directory> <session id> <todo id> [token path]
#
# The session and todo are the rehearsal Do's: the one session left revivable
# and the one todo left open. The token path is the account file it spawns on
# (default /data/home/.afk/accounts/hub-fixture.token, the hub's own fixture
# account). It prints psql's row counts and the counts it leaves, never a
# row's content, and is the only route by which a session reaches the copy's
# database (the ops manager's fence, AFK-1939).
#
# It refuses unless:
#   - afk's server is at 0 replicas, so nothing has read the copy yet;
#   - afk-pg archives to a `<name>-rehearsal-<n>` folder, which only a
#     rehearsal's copy does, so it never touches the real board;
#   - the database is `afk`, the restored board's, never the fixture board's
#     afk_fixture;
#   - afk-pg is a primary (promoted), since a replica can't be written.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory> <session id> <todo id> [token path]}" && pwd)"
SESSION="${2:?the session id of the rehearsal Do}"
TODO="${3:?the todo id of the rehearsal Do}"
TOKEN="${4:-/data/home/.afk/accounts/hub-fixture.token}"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
k() { kubectl --context "$CTX" -n afk "$@"; }

[[ "$SESSION" =~ ^[0-9a-f-]{36}$ && "$TODO" =~ ^[0-9a-f-]{36}$ ]] || { echo "✗ the session and todo are ids" >&2; exit 1; }
[[ "$TOKEN" =~ ^/[A-Za-z0-9._/-]+$ ]] || { echo "✗ the token path is a plain absolute path" >&2; exit 1; }

replicas="$(k get deployment afk-hub -o jsonpath='{.spec.replicas}')"
[ "$replicas" = 0 ] || { echo "✗ afk-hub is at $replicas replicas: hold it at 0 (server.replicas) before the copy is made inert" >&2; exit 1; }

# Only a rehearsal's copy archives to a devsquad-hub-rehearsal-N folder: the
# fixture board archives to devsquad-hub, and the real board from the switch
# to devsquad-hub-afk. So this never runs on the board itself (AFK-3094).
archive="$(k get cluster afk-pg -o jsonpath='{.spec.plugins[?(@.isWALArchiver==true)].parameters.serverName}')"
[[ "$archive" =~ ^[a-z0-9-]+-rehearsal-[0-9]+$ ]] \
  || { echo "✗ afk-pg archives to '${archive:-nothing}', not a rehearsal's folder: this is no rehearsal copy" >&2; exit 1; }

primary="$(k get cluster afk-pg -o jsonpath='{.status.currentPrimary}')"
[ -n "$primary" ] || { echo "✗ afk-pg has no primary" >&2; exit 1; }
psql() { k exec -i "$primary" -c postgres -- psql -X -v ON_ERROR_STOP=1 -d afk "$@"; }

[ "$(psql -At -c 'SELECT pg_is_in_recovery()')" = f ] || { echo "✗ afk-pg is still a replica: promote it first" >&2; exit 1; }
[ "$(psql -At -c "SELECT count(*) FROM sessions WHERE id = '$SESSION' AND cli_session_id IS NOT NULL")" = 1 ] \
  || { echo "✗ the copy has no revivable session $SESSION" >&2; exit 1; }
[ "$(psql -At -c "SELECT count(*) FROM todos WHERE id = '$TODO'")" = 1 ] || { echo "✗ the copy has no todo $TODO" >&2; exit 1; }

# psql prints each statement's tag (UPDATE 12) and the closing counts: nothing else.
psql -v session="$SESSION" -v todo="$TODO" -v token="$TOKEN" < "$DIR/rehearsal-inert.sql"
echo "✓ the copy is inert: only session $SESSION can start"
