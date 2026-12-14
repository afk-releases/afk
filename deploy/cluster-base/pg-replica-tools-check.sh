#!/usr/bin/env bash
#
# What afk-pg's replica restarter and slot keeper may do on the hub's cluster
# (AFK-14112), read by `kubectl auth can-i --as` each: the check mode of
# deploy/cluster-base/install.sh runs this as the bundle's deliverer after
# every delivery, one that changed nothing included, where hub.env says
# AFK_PG_REPLICA_TOOLS=true, so no session impersonates either and no person
# runs it. It prints every answer, so the delivery's output (list_deliveries
# hub-bundle) is the record, then a pass line, or each wrong answer and a
# non-zero exit. Which change to Cluster afk-pg the slot keeper may make is
# its admission policy's, which can-i doesn't read:
# cell-agent/pg-replica-tools.kube.test.ts proves that.
#
#   deploy/cluster-base/pg-replica-tools-check.sh <kube context>
set -euo pipefail

CTX="${1:?usage: $0 <kube context>}"
bad=()
ask() {
  local as=$1 answer
  # shellcheck disable=SC2086
  answer=$(kubectl --context "$CTX" auth can-i --as "system:serviceaccount:$as:$as" $2 2>/dev/null || true)
  [ -n "$answer" ] || answer=no
  echo "  $as can-i $2: $answer"
  # AKS's Azure RBAC authorizer appends its own reason to a denial ("no -
  # Azure does not have opinion for this user."), so the first word is the answer.
  [ "${answer%% *}" = "$3" ] || bad+=("$as $2: $answer, not $3")
}

# Never, for either: another pod or Cluster, a list or watch, exec, an
# eviction, Secrets, Backups, another namespace, a token of its own,
# anything cluster-wide.
never=("delete pods/afk-pg-3 -n afk" "delete pods/afk-hub -n afk" "get pods/afk-pg-1 -n afk" "list pods -n afk"
       "watch pods -n afk" "deletecollection pods -n afk" "create pods --subresource=exec -n afk"
       "create pods/afk-pg-1 --subresource=eviction -n afk" "patch pods/afk-pg-1 -n afk"
       "get clusters.postgresql.cnpg.io/other -n afk" "list clusters.postgresql.cnpg.io -n afk"
       "delete clusters.postgresql.cnpg.io/afk-pg -n afk" "patch clusters.postgresql.cnpg.io/afk-pg --subresource=status -n afk"
       "create backups.postgresql.cnpg.io -n afk" "get secrets -n afk" "list secrets -n afk" "get configmaps -n afk"
       "patch deployments.apps -n afk" "delete pods/afk-pg-1 -n default" "get clusters.postgresql.cnpg.io/afk-pg -n default"
       "list nodes" "impersonate serviceaccounts" "create clusterroles.rbac.authorization.k8s.io"
       "escalate roles.rbac.authorization.k8s.io -n afk" "bind roles.rbac.authorization.k8s.io -n afk")

# The restarter: a replica's pod deleted, the Cluster read, nothing else.
R=afk-pg-restarter
for want in "delete pods/afk-pg-1 -n afk" "delete pods/afk-pg-2 -n afk" "get clusters.postgresql.cnpg.io/afk-pg -n afk"; do
  ask $R "$want" yes
done
for not in "${never[@]}" "patch clusters.postgresql.cnpg.io/afk-pg -n afk" "update clusters.postgresql.cnpg.io/afk-pg -n afk" \
            "create serviceaccounts --subresource=token -n $R" "get secrets -n $R"; do
  ask $R "$not" no
done

# The slot keeper: the Cluster read and patched, nothing else; its policy
# holds the patch to the HA slot switch.
S=afk-pg-slot-keeper
for want in "get clusters.postgresql.cnpg.io/afk-pg -n afk" "patch clusters.postgresql.cnpg.io/afk-pg -n afk"; do
  ask $S "$want" yes
done
for not in "${never[@]}" "delete pods/afk-pg-1 -n afk" "delete pods/afk-pg-2 -n afk" \
            "create serviceaccounts --subresource=token -n $S" "get secrets -n $S"; do
  ask $S "$not" no
done

if [ ${#bad[@]} -eq 0 ]; then
  echo "✓ afk-pg's replica restarter deletes a replica's pod and reads Cluster afk-pg, and its slot keeper reads and patches Cluster afk-pg, nothing else"
else
  printf '✗ afk-pg'"'"'s replica tools: %s\n' "${bad[@]}" >&2
  exit 1
fi
