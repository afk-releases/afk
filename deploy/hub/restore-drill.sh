#!/usr/bin/env bash
#
# A hub's restore drill (AFK-1960): proves afk-pg's backups restore, by
# recovering the latest base backup into namespace afk-restore-drill
# (restore-drill.yaml), reading back a row written before that backup, and
# deleting the namespace, whatever happened.
#
#   deploy/hub/restore-drill.sh <hub directory>   # reads its hub.env
#
# The hub directory is an installation's, as for install.sh. Its hub.env
# holds AFK_RESTORE_DRILL_CLIENT_ID, the client id of the drill's managed
# identity, which the installation's bootstrap federates to
# afk-restore-drill/afk-pg-drill with read-only access to the backup
# container. It's a value, as values.yaml's backup.clientId is, so the drill
# needs no az: only kubectl to the hub. Everything else is read from the
# live afk-pg in namespace afk: where it archives, the server name, its image,
# database and volume sizes. Nothing here writes to afk-pg or its backups, or
# prints a row's content: the read-back is a todo's id and time, and a count.
#
# On EKS (AFK-3006), hub.env says AFK_CLOUD=aws, and the drill is
# restore-drill-aws.yaml, which reads s3:// as the bootstrap's
# pg_restore_drill role, let only read afk-pg's prefix of the backup bucket.
# EKS Pod Identity gives it to afk-restore-drill/afk-pg-drill alone, by the
# hub root's association (AFK-2146), so hub.env names no role. Where it names
# AFK_RESTORE_DRILL_ROLE_ARN, a role IRSA trusts for that service account,
# the drill's service account carries it instead.
#
# It also reports afk-home's weekly snapshot check (AFK-4954), which the hub
# chart runs itself (templates/home-snapshots.yaml), so no session ever holds
# a disk with /data/secrets on it: the line the newest finished claim maker
# left as its termination message, with the check's counts copied into it,
# since the check's own Job goes 10 minutes after it ends. It fails where that
# run failed, or where none has finished in 8 days once the check is older
# than that; a hub with no check, or one not yet due, is reported and passes.
#
# And OpenBao's weekly restore check (AFK-5749), which install.sh delivers to
# an Azure hub (openbao/restore-check.yaml): it reads only CronJob
# openbao-restore-check's times in namespace openbao, never a pod, a log or a
# value there, and fails where its latest run didn't succeed, or where no
# success has come in 8 days once the check is older than that.
#
# On azure, before anything reads the backups, it probes the cell fence's
# hold on where the namespace's pods send (AFK-6561): a pod of the drill's own
# image, as the default ServiceAccount, must fail to look up github.com and to
# reach 1.1.1.1:443, and must look up and reach on 443 the backup account's
# host and login.microsoftonline.com; and a dry run of a NetworkPolicy there
# with an egress rule must be refused. A miss fails the drill, so the board's
# copy is never restored into an open namespace. Until the cell's fence holds
# the namespace (its admission policy afk-sessions-kube names it fenced, with
# the rule against egress), it says the egress isn't held yet and goes on.
#
# It ends with one line, RESULT passed or RESULT failed, to record.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory>, an installation hub/ holding hub.env}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
SRC=afk
NS=afk-restore-drill
k() { kubectl --context "$CTX" "$@"; }

result="failed (see the line above)"
finish() {
  k delete namespace "$NS" --ignore-not-found --wait=true --timeout=10m >/dev/null || result="failed (namespace $NS not deleted)"
  echo "RESULT $result"
}
trap finish EXIT
fail() { result="failed: $*"; exit 1; }

# A drill left from a run that was killed goes first.
k delete namespace "$NS" --ignore-not-found --wait=true --timeout=10m >/dev/null

# The manifest's lines marked IRSA only, kept unmarked unless left out below.
IRSA='s/ *# IRSA only$//'
case "${AFK_CLOUD:-azure}" in
  azure)
    MANIFEST="$DIR/restore-drill.yaml"
    IDENTITY="${AFK_RESTORE_DRILL_CLIENT_ID:-}"
    [ -n "$IDENTITY" ] || fail "hub.env holds no AFK_RESTORE_DRILL_CLIENT_ID" ;;
  aws)
    MANIFEST="$DIR/restore-drill-aws.yaml"
    IDENTITY="${AFK_RESTORE_DRILL_ROLE_ARN:-}"
    # Pod Identity's association needs nothing of the manifest: IRSA's lines
    # only where a role is named.
    if [ -z "$IDENTITY" ]; then IRSA='/# IRSA only$/d'; fi ;;
  *) fail "hub.env: AFK_CLOUD is azure or aws, not $AFK_CLOUD" ;;
esac

# afk-home's snapshot check, first, since afk-pg's restore can take hours.
HOME_FAILED=""
finished() {
  k -n "$SRC" get jobs -l "app=$1" -o json | jq -c '
    [.items[] | . as $j | ($j.status.conditions // [])
      | map(select((.type == "Complete" or .type == "Failed") and .status == "True")) | first
      | select(.) | {name: $j.metadata.name, ok: (.type == "Complete"), at: .lastTransitionTime}]
    | sort_by(.at) | last // empty'
}
said() { k -n "$SRC" get pods -l "job-name=$1" -o json | jq -r '[.items[].status.containerStatuses[]?.state.terminated.message // empty] | first // ""'; }
CHECK_MADE=$(k -n "$SRC" get cronjob afk-home-restore-claim --ignore-not-found -o jsonpath='{.metadata.creationTimestamp}')
if [ -z "$CHECK_MADE" ]; then
  HOME_REPORT="afk-home: no snapshot check on this hub"
else
  CHECK=$(finished afk-home-restore-claim)
  age_days() { jq -nr --arg at "$1" '((now - ($at | fromdateiso8601)) / 86400) | floor'; }
  if [ -z "$CHECK" ]; then
    if [ "$(age_days "$CHECK_MADE")" -ge 8 ]; then
      HOME_FAILED="afk-home's snapshot check, made $CHECK_MADE, has never finished"
    else
      HOME_REPORT="afk-home: the snapshot check, made $CHECK_MADE, isn't due yet"
    fi
  else
    CHECK_NAME=$(jq -r .name <<<"$CHECK"); CHECK_AT=$(jq -r .at <<<"$CHECK")
    SAID=$(said "$CHECK_NAME")
    if [ "$(jq -r .ok <<<"$CHECK")" != true ]; then
      HOME_FAILED="afk-home's snapshot check $CHECK_NAME failed at $CHECK_AT: ${SAID:-no message}"
    elif [ "$(age_days "$CHECK_AT")" -ge 8 ]; then
      HOME_FAILED="afk-home's snapshot check last finished at $CHECK_AT, over 8 days ago"
    else
      HOME_REPORT="afk-home: $CHECK_NAME at $CHECK_AT: $SAID"
    fi
  fi
fi
echo "${HOME_REPORT:-$HOME_FAILED}"

# OpenBao's weekly restore check (AFK-5749), from CronJob
# openbao-restore-check's status alone: its Job and pod go minutes after a
# run, whatever happened, so its times are what's left. A run scheduled over
# an hour ago (its Job's deadline is 30 minutes) with no success since has
# failed.
OPENBAO_FAILED=""
OPENBAO_CHECK=$(k -n openbao get cronjob openbao-restore-check --ignore-not-found -o json)
if [ -z "$OPENBAO_CHECK" ]; then
  OPENBAO_REPORT="OpenBao: no restore check on this hub"
else
  OPENBAO_REPORT=$(jq -r '
    .metadata.creationTimestamp as $made | (.status.lastScheduleTime // "") as $ran | (.status.lastSuccessfulTime // "") as $ok
    | def days(t): (now - (t | fromdateiso8601)) / 86400;
    if $ran != "" and ($ok == "" or $ok < $ran) and (now - ($ran | fromdateiso8601)) > 3600 then
      "FAILED OpenBao'"'"'s restore check run scheduled at \($ran) never succeeded" + (if $ok == "" then "" else " (its last success was at \($ok))" end)
    elif $ok == "" then
      if days($made) >= 8 then "FAILED OpenBao'"'"'s restore check, made \($made), has never succeeded"
      else "OpenBao: the restore check, made \($made), isn'"'"'t due yet" end
    elif days($ok) >= 8 then "FAILED OpenBao'"'"'s restore check last succeeded at \($ok), over 8 days ago"
    else "OpenBao: the restore check restored the newest snapshot into a throwaway, unsealed, at \($ok)" end' <<<"$OPENBAO_CHECK")
fi
case "$OPENBAO_REPORT" in "FAILED "*) OPENBAO_FAILED=${OPENBAO_REPORT#FAILED } ;; esac
echo "${OPENBAO_FAILED:-$OPENBAO_REPORT}"

PG=$(k -n "$SRC" get cluster.postgresql.cnpg.io afk-pg -o json)
pg() { jq -er "$1" <<<"$PG"; }
DEST=$(k -n "$SRC" get objectstore.barmancloud.cnpg.io afk-backups -o jsonpath='{.spec.configuration.destinationPath}')
[ -n "$DEST" ] || fail "afk-pg has no ObjectStore afk-backups"
SERVER=$(pg '.spec.plugins[] | select(.name == "barman-cloud.cloudnative-pg.io") | .parameters.serverName')
IMAGE=$(pg .spec.imageName)
# Whichever way afk-pg was bootstrapped: initdb on a hub made afresh,
# recovery on one moved from another board's archive, as Dev Squad's was from
# the M5 (AFK-815, AFK-3958), or pg_basebackup.
DB=$(pg '.spec.bootstrap | (.initdb // .recovery // .pg_basebackup).database')
STORAGE=$(pg .spec.storage.size)
WAL=$(pg .spec.walStorage.size)
CLASS=$(pg .spec.storage.storageClass)

# The newest completed base backup, and when it began: a todo created before
# then is in it, whatever WAL the recovery replays on top.
BACKUP=$(k -n "$SRC" get backups.postgresql.cnpg.io -o json | jq -c '
  [.items[] | select(.spec.cluster.name == "afk-pg" and .status.phase == "completed")]
  | sort_by(.status.stoppedAt) | last // empty')
[ -n "$BACKUP" ] || fail "afk-pg has no completed backup"
BACKUP_NAME=$(jq -r .metadata.name <<<"$BACKUP")
BACKUP_AT=$(jq -r .status.startedAt <<<"$BACKUP")
echo "Restoring $SERVER's latest base backup ($BACKUP_NAME, begun $BACKUP_AT) into $NS"

# The manifest, then the drill's RBAC, held apart (restore-drill-rbac.yaml, AFK-10812).
render() {
  sed -e "s|__DESTINATION_PATH__|$DEST|" -e "s|__SERVER_NAME__|$SERVER|" -e "s|__IMAGE__|$IMAGE|" \
    -e "s|__DATABASE__|$DB|" -e "s|__STORAGE__|$STORAGE|" -e "s|__WAL_STORAGE__|$WAL|" \
    -e "s|__STORAGE_CLASS__|$CLASS|g" -e "s|__CLIENT_ID__|$IDENTITY|" -e "s|__ROLE_ARN__|$IDENTITY|" \
    -e "$IRSA" "$MANIFEST" "$DIR/restore-drill-rbac.yaml"
}
# Server-side, since a session's identity can't read a binding before it is
# made (AFK-2708); then until its read of the namespace is granted.
apply() { render | k apply --server-side --field-manager=afk-restore-drill "$@" -f - >/dev/null; }
granted() { for _ in $(seq 30); do [ "$(k -n "$NS" auth can-i list pods 2>/dev/null)" = yes ] && break; sleep 1; done; }

# The fence's hold on where a pod here sends (AFK-6561), before anything reads the backups.
HELD_RULE="a NetworkPolicy a session's identity writes in a fenced namespace has no egress rule"
probe_fence() {
  local blob said phase
  if [ "$(k get validatingadmissionpolicy afk-sessions-kube -o json 2>/dev/null | jq -r --arg ns "\"$NS\"" --arg rule "$HELD_RULE" '
    ([.spec.variables[]? | select(.name == "fenced") | .expression | contains($ns)] | any)
    and ([.spec.validations[]?.message] | index($rule) != null)')" != true ]; then
    echo "probe: $NS's egress isn't held yet: this cell's fence doesn't fence it, so the drill goes on unprobed"
    return 0
  fi
  blob=$(sed -E 's|^https://([^/]+)/.*|\1|' <<<"$DEST")
  said=$(k -n "$NS" apply --dry-run=server -f - 2>&1 <<YAML || true
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: fence-probe-egress, namespace: $NS }
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress: [{}]
YAML
)
  grep -q "has no egress rule" <<<"$said" || fail "the fence let a NetworkPolicy in $NS add egress: $said"
  k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Pod
metadata: { name: fence-probe, namespace: $NS }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  containers:
    - name: probe
      image: $IMAGE
      env: [{ name: REACH, value: "$blob login.microsoftonline.com" }]
      command:
        - bash
        - -c
        - |
          ok=1
          miss() { echo "probe: \$*"; ok=0; }
          tcp() { timeout "\$2" bash -c "</dev/tcp/\$1/443" 2>/dev/null; }
          if getent hosts github.com >/dev/null; then miss "github.com resolved"; else echo "probe: github.com not resolved"; fi
          if tcp 1.1.1.1 5; then miss "1.1.1.1:443 reached"; else echo "probe: 1.1.1.1:443 not reached"; fi
          # A few tries each, since a new pod's policy can take a moment to apply.
          for h in \$REACH; do
            reached=""
            for _ in 1 2 3; do
              if getent hosts "\$h" >/dev/null && tcp "\$h" 10; then reached=yes; break; fi
              sleep 5
            done
            if [ -n "\$reached" ]; then echo "probe: \$h:443 reached"; else miss "\$h:443 not looked up and reached"; fi
          done
          [ "\$ok" = 1 ]
YAML
  for _ in $(seq 60); do
    phase=$(k -n "$NS" get pod fence-probe -o jsonpath='{.status.phase}' || true)
    case "$phase" in Succeeded | Failed) break ;; esac
    sleep 3
  done
  k -n "$NS" logs fence-probe || true
  k -n "$NS" delete pod fence-probe --wait=false >/dev/null || true
  [ "$phase" = Succeeded ] || fail "the fence probe in $NS ended ${phase:-unstarted}, so $NS's egress isn't held"
}

if [ "${AFK_CLOUD:-azure}" = azure ]; then
  apply -l afk.dev-squad.com/drill=fence
  granted
  probe_fence
fi
apply
granted

# Two hours: the real board's base backup takes about an hour to write, and
# the drill replays its WAL on top at 500m CPU (AFK-3958).
if ! k -n "$NS" wait --for=condition=Ready cluster.postgresql.cnpg.io/afk-pg-drill --timeout=2h >/dev/null; then
  k -n "$NS" get cluster.postgresql.cnpg.io afk-pg-drill \
    -o jsonpath='{.status.phase}: {.status.phaseReason}{"\n"}' || true
  k -n "$NS" get pods -o wide || true
  fail "the drill cluster wasn't Ready within 2 hours"
fi

psql() { k -n "$NS" exec afk-pg-drill-1 -c postgres -- psql -d "$DB" -v ON_ERROR_STOP=1 -Atc "$1"; }
SCHEMA=$(psql "SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relname = 'todos' AND c.relkind = 'r' ORDER BY n.nspname = 'public' LIMIT 1")
[ -n "$SCHEMA" ] || fail "the restored $DB has no todos table"
ROW=$(psql "SELECT id || ' at ' || created_at || ', of ' || (SELECT count(*) FROM \"$SCHEMA\".todos) || ' todos'
  FROM \"$SCHEMA\".todos WHERE created_at < '$BACKUP_AT'::timestamptz ORDER BY created_at DESC LIMIT 1")
[ -n "$ROW" ] || fail "the restored $DB has no todo from before $BACKUP_AT"
echo "Read back from $DB ($SCHEMA): todo $ROW"
[ -z "$HOME_FAILED" ] || fail "$HOME_FAILED, though $SERVER's backup $BACKUP_NAME restored"
[ -z "$OPENBAO_FAILED" ] || fail "$OPENBAO_FAILED, though $SERVER's backup $BACKUP_NAME restored"
result="passed: $SERVER's backup $BACKUP_NAME (begun $BACKUP_AT) restored into $NS; todo $ROW; $HOME_REPORT; $OPENBAO_REPORT"
