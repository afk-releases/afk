#!/usr/bin/env bash
#
# What each of a hub's backup identities can reach in the backup container
# (AFK-1984, AFK-4438): the bootstrap confines each to its own folder, and
# this shows it. One pod per identity, as the service account the identity
# is federated to, runs backup-reach/probe.py: a read and a list inside its
# folder and in another identity's, a list of the container's root, and for
# the two that write a Blob Batch delete inside and outside, as
# barman-cloud's retention deletes are sent, and a Delete Container their
# role refuses. Every name it touches doesn't exist, so nothing is read,
# written or deleted; it prints status and error codes only, and deletes its
# pods. Last, az reads the account's allowSharedKeyAccess, which must be
# false: a pod can't tell it, since Azure refuses a made-up shared key as
# AuthenticationFailed whether the account takes one or not.
#
#   deploy/hub/backup-reach.sh <hub directory>   # reads its hub.env
#
#   afk-pg's        afk/afk-pg, its folder the live afk-pg's serverName
#   OpenBao's       openbao/openbao, its folder AFK_SNAPSHOT_PREFIX
#   the drill's     afk-restore-drill/afk-pg-drill, made here as the drill
#                   makes it, reading afk-pg's folder; refused while a drill
#                   runs, since the namespace is the drill's
#
# A person's run, since no session may run a pod as these service accounts,
# signed in with az to AFK_SUBSCRIPTION. Azure only. It ends with one line, RESULT passed or RESULT failed.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory>, an installation hub/ holding hub.env}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
DRILL=afk-restore-drill
POD=afk-backup-reach
k() { kubectl --context "$CTX" "$@"; }

result="failed (see the lines above)"
made_drill=0
finish() {
  k -n afk delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  k -n openbao delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  if [ "$made_drill" = 1 ]; then
    k delete namespace "$DRILL" --ignore-not-found --wait=true --timeout=5m >/dev/null || result="failed (namespace $DRILL not deleted)"
  fi
  echo "RESULT $result"
}
trap finish EXIT
fail() { result="failed: $*"; exit 1; }

[ "${AFK_CLOUD:-azure}" = azure ] || fail "only an Azure hub's backups are confined by condition"
: "${AFK_SNAPSHOT_ACCOUNT:?hub.env holds no AFK_SNAPSHOT_ACCOUNT}" "${AFK_SNAPSHOT_CONTAINER:?}" "${AFK_SNAPSHOT_PREFIX:?}" "${AFK_RESTORE_DRILL_CLIENT_ID:?}" "${AFK_SUBSCRIPTION:?}"

DEST=$(k -n afk get objectstore.barmancloud.cnpg.io afk-backups -o jsonpath='{.spec.configuration.destinationPath}')
SERVER=$(k -n afk get cluster.postgresql.cnpg.io afk-pg -o json \
  | jq -er '.spec.plugins[] | select(.name == "barman-cloud.cloudnative-pg.io") | .parameters.serverName')
[[ "$DEST" =~ ^https://([^./]+)\.blob\.core\.windows\.net/([^/]+)/?$ ]] || fail "afk-pg archives to $DEST, not an Azure container's root"
[ "${BASH_REMATCH[1]}" = "$AFK_SNAPSHOT_ACCOUNT" ] && [ "${BASH_REMATCH[2]}" = "$AFK_SNAPSHOT_CONTAINER" ] \
  || fail "afk-pg's archive ($DEST) isn't the container OpenBao's snapshots go to"
PG_FOLDER="$SERVER/"
case "$PG_FOLDER" in "$AFK_SNAPSHOT_PREFIX"*) fail "afk-pg's folder is under OpenBao's" ;; esac
case "$AFK_SNAPSHOT_PREFIX" in "$SERVER"*) fail "OpenBao's folder starts with afk-pg's serverName" ;; esac

if k get namespace "$DRILL" >/dev/null 2>&1; then
  fail "namespace $DRILL exists: a restore drill is running, or one was left; run this after it"
fi

# One pod, run to its end: its CHECK lines, or nothing where it failed.
probe() { # namespace, service account, folder, outside, batch
  local ns=$1 sa=$2 folder=$3 outside=$4 batch=$5 phase=""
  jq -n --arg ns "$ns" --arg sa "$sa" --arg pod "$POD" --rawfile script "$DIR/backup-reach/probe.py" \
    --arg account "$AFK_SNAPSHOT_ACCOUNT" --arg container "$AFK_SNAPSHOT_CONTAINER" \
    --arg folder "$folder" --arg outside "$outside" --arg batch "$batch" '{
      apiVersion: "v1", kind: "Pod",
      metadata: { name: $pod, namespace: $ns, labels: { "azure.workload.identity/use": "true" } },
      spec: {
        serviceAccountName: $sa, automountServiceAccountToken: false, restartPolicy: "Never",
        securityContext: { runAsUser: 65534, runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
        containers: [{
          name: "probe",
          image: "python:3.13-alpine@sha256:2d9aefe2fef018a7eb2c13064c89c71929800fd2e5dccdbf52ea5da5bb8d929a",
          command: ["python3", "-c", $script],
          env: [
            { name: "ACCOUNT", value: $account }, { name: "CONTAINER", value: $container },
            { name: "FOLDER", value: $folder }, { name: "OUTSIDE", value: $outside }, { name: "BATCH", value: $batch }
          ],
          securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
          resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "64Mi" } }
        }]
      }
    }' | k apply -f - >/dev/null
  for _ in $(seq 90); do
    phase=$(k -n "$ns" get pod "$POD" -o jsonpath='{.status.phase}' 2>/dev/null || true)
    case "$phase" in Succeeded|Failed) break ;; esac
    sleep 2
  done
  k -n "$ns" logs "$POD" 2>/dev/null | grep '^CHECK ' || echo "CHECK pod-$phase none ran"
  k -n "$ns" delete pod "$POD" --wait=true --timeout=2m >/dev/null
}

# Each line: the identity, then each request's status against the one its
# folder's condition gives.
ok=1
report() { # identity
  while read -r _ what got expected; do
    if [ "$got" = "$expected" ]; then mark=ok; else mark=WRONG; ok=0; fi
    printf '%-8s %-14s %-8s expected %-8s %s\n' "$1" "$what" "$got" "$expected" "$mark"
  done
}

report afk-pg < <(probe afk afk-pg "$PG_FOLDER" "$AFK_SNAPSHOT_PREFIX" 1)
report openbao < <(probe openbao openbao "$AFK_SNAPSHOT_PREFIX" "$PG_FOLDER" 1)

# The drill's service account, as restore-drill.yaml has CloudNativePG make it.
made_drill=1
k create namespace "$DRILL" >/dev/null
k -n "$DRILL" create serviceaccount afk-pg-drill >/dev/null
k -n "$DRILL" annotate serviceaccount afk-pg-drill "azure.workload.identity/client-id=$AFK_RESTORE_DRILL_CLIENT_ID" >/dev/null
report drill < <(probe "$DRILL" afk-pg-drill "$PG_FOLDER" "$AFK_SNAPSHOT_PREFIX" 0)
shared=$(az storage account show --subscription "$AFK_SUBSCRIPTION" -n "$AFK_SNAPSHOT_ACCOUNT" --query allowSharedKeyAccess -o tsv 2>/dev/null || true)
report account <<<"CHECK shared-key ${shared:-unread} false"

[ "$ok" = 1 ] || exit 1
result="passed: each backup identity reached its own folder and was refused outside it, and the account takes no shared key"
