#!/usr/bin/env bash
#
# What the soak's restarter may do on a staging cluster (AFK-5517, the
# Security lead's terms in AFK-7899), read by `kubectl auth can-i --as` it:
# the check mode of deploy/cluster-base/install.sh runs this as the bundle's
# deliverer after every delivery, one that changed nothing included
# (AFK-10839), so no session impersonates it and no person runs it. It prints every answer, so the delivery's output (list_deliveries
# stg-hub-bundle) is the record, then a pass line, or each wrong answer and
# a non-zero exit.
#
#   deploy/cluster-base/staging-restarter-check.sh <kube context>
set -euo pipefail

CTX="${1:?usage: $0 <kube context>}"
AS=system:serviceaccount:afk-stg-restarter:afk-stg-restarter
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

# What `rollout restart deployment/afk-hub` and its `rollout status` need.
for want in "get deployments.apps/afk-hub -n afk" "patch deployments.apps/afk-hub -n afk" \
            "list deployments.apps/afk-hub -n afk" "watch deployments.apps/afk-hub -n afk"; do
  ask "$want" yes
done
# Nothing else: another workload, ReplicaSets, pods, Secrets, ConfigMaps, a subresource that
# reaches a pod or a service, a write beyond the one patch, another
# namespace, anything cluster-wide.
for never in "patch deployments.apps/afk-gateway -n afk" "list deployments.apps -n afk" "create deployments.apps -n afk" \
             "delete deployments.apps/afk-hub -n afk" "update deployments.apps/afk-hub -n afk" \
             "patch deployments.apps/afk-hub --subresource=scale -n afk" "patch statefulsets.apps -n afk" \
             "list replicasets.apps -n afk" "get pods -n afk" "list pods -n afk" \
             "get secrets -n afk" "list secrets -n afk" "get configmaps -n afk" \
             "create pods -n afk" "delete pods -n afk" "create pods --subresource=exec -n afk" \
             "create pods --subresource=attach -n afk" "create pods --subresource=portforward -n afk" \
             "get pods --subresource=proxy -n afk" "get services --subresource=proxy -n afk" \
             "get secrets -n afk-stg-restarter" "create serviceaccounts --subresource=token -n afk-stg-restarter" \
             "get pods -n default" "patch deployments.apps -n default" "list secrets -A" "list nodes" \
             "get nodes --subresource=proxy" "impersonate serviceaccounts" "create clusterroles.rbac.authorization.k8s.io" \
             "escalate roles.rbac.authorization.k8s.io -n afk" "bind roles.rbac.authorization.k8s.io -n afk"; do
  ask "$never" no
done

if [ ${#bad[@]} -eq 0 ]; then
  echo "✓ the soak's restarter: get, list, watch and patch afk-hub in afk by name, nothing else"
else
  printf '✗ the soak'"'"'s restarter: %s\n' "${bad[@]}" >&2
  exit 1
fi
