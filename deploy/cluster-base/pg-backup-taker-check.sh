#!/usr/bin/env bash
#
# What afk-pg's backup taker may do on the hub's cluster (AFK-12382), read by
# `kubectl auth can-i --as` it: the check mode of
# deploy/cluster-base/install.sh runs this as the bundle's deliverer after
# every delivery, one that changed nothing included, where hub.env says
# AFK_PG_BACKUP_TAKER=true, so no session impersonates it and no person runs
# it. It prints every answer, so the delivery's output (list_deliveries
# hub-bundle) is the record, then a pass line, or each wrong answer and a
# non-zero exit. Which Backup it may create is its admission policy's, which
# can-i doesn't read: cell-agent/pg-backup-taker.kube.test.ts proves that.
#
#   deploy/cluster-base/pg-backup-taker-check.sh <kube context>
set -euo pipefail

CTX="${1:?usage: $0 <kube context>}"
AS=system:serviceaccount:afk-pg-backup-taker:afk-pg-backup-taker
bad=()
ask() {
  local answer
  # shellcheck disable=SC2086
  answer=$(kubectl --context "$CTX" auth can-i --as "$AS" $1 2>/dev/null || true)
  [ -n "$answer" ] || answer=no
  echo "  can-i $1: $answer"
  # AKS's Azure RBAC authorizer appends its own reason to a denial ("no -
  # Azure does not have opinion for this user."), so the first word is the answer.
  [ "${answer%% *}" = "$2" ] || bad+=("$1: $answer, not $2")
}

# What take-base-backup needs: the Backups in afk read, and one made.
for want in "create backups.postgresql.cnpg.io -n afk" "get backups.postgresql.cnpg.io -n afk" \
            "list backups.postgresql.cnpg.io -n afk"; do
  ask "$want" yes
done
# Nothing else: a Backup changed or deleted, the Cluster, the schedule, pods,
# Secrets, a subresource that reaches a pod, another namespace, a token of
# its own, anything cluster-wide.
for never in "update backups.postgresql.cnpg.io -n afk" "patch backups.postgresql.cnpg.io -n afk" \
             "delete backups.postgresql.cnpg.io -n afk" "patch backups.postgresql.cnpg.io --subresource=status -n afk" \
             "watch backups.postgresql.cnpg.io -n afk" \
             "get clusters.postgresql.cnpg.io/afk-pg -n afk" "patch clusters.postgresql.cnpg.io/afk-pg -n afk" \
             "create scheduledbackups.postgresql.cnpg.io -n afk" "patch scheduledbackups.postgresql.cnpg.io -n afk" \
             "create poolers.postgresql.cnpg.io -n afk" \
             "get pods -n afk" "list pods -n afk" "delete pods -n afk" "create pods --subresource=exec -n afk" \
             "get secrets -n afk" "list secrets -n afk" "get configmaps -n afk" \
             "patch deployments.apps -n afk" "create backups.postgresql.cnpg.io -n default" \
             "list backups.postgresql.cnpg.io -A" "get secrets -n afk-pg-backup-taker" \
             "create serviceaccounts --subresource=token -n afk-pg-backup-taker" "list nodes" \
             "impersonate serviceaccounts" "create clusterroles.rbac.authorization.k8s.io" \
             "escalate roles.rbac.authorization.k8s.io -n afk" "bind roles.rbac.authorization.k8s.io -n afk"; do
  ask "$never" no
done

if [ ${#bad[@]} -eq 0 ]; then
  echo "✓ afk-pg's backup taker: create, get and list Backups in afk, nothing else"
else
  printf '✗ afk-pg'"'"'s backup taker: %s\n' "${bad[@]}" >&2
  exit 1
fi
