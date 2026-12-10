#!/usr/bin/env bash
#
# What the node upgrader may do on a one-node installation's cluster
# (AFK-13696), read by `kubectl auth can-i --as` it: the check mode of
# deploy/cluster-base/install.sh runs this as the bundle's deliverer after
# every delivery, one that changed nothing included, where hub.env says
# AFK_NODE_UPGRADER=true, so no session impersonates it and no person runs
# it. It prints every answer, so the delivery's output is the record, then a
# pass line, or each wrong answer and a non-zero exit. Which Plan it may
# write is its admission policy's, which can-i doesn't read:
# cell-agent/node-upgrader.kube.test.ts proves that.
#
#   deploy/cluster-base/node-upgrader-check.sh <kube context>
set -euo pipefail

CTX="${1:?usage: $0 <kube context>}"
AS=system:serviceaccount:afk-node-upgrader:afk-node-upgrader
bad=()
ask() {
  local answer
  # shellcheck disable=SC2086
  answer=$(kubectl --context "$CTX" auth can-i --as "$AS" $1 2>/dev/null || true)
  [ -n "$answer" ] || answer=no
  echo "  can-i $1: $answer"
  [ "${answer%% *}" = "$2" ] || bad+=("$1: $answer, not $2")
}

# What a node delivery needs: a Plan made, and its two read and changed.
for want in "create plans.upgrade.cattle.io -n system-upgrade" \
            "get plans.upgrade.cattle.io/afk-node-upgrade -n system-upgrade" "patch plans.upgrade.cattle.io/afk-node-upgrade -n system-upgrade" \
            "get plans.upgrade.cattle.io/afk-node-reboot -n system-upgrade" "patch plans.upgrade.cattle.io/afk-node-reboot -n system-upgrade"; do
  ask "$want" yes
done
# Nothing else: another Plan read or changed, a Plan deleted or its status
# written, the controller's jobs, pods and Secrets, a subresource that reaches
# a pod, the node, another namespace, a token of its own, anything cluster-wide.
for never in "get plans.upgrade.cattle.io/other -n system-upgrade" "patch plans.upgrade.cattle.io/other -n system-upgrade" \
             "list plans.upgrade.cattle.io -n system-upgrade" "watch plans.upgrade.cattle.io -n system-upgrade" \
             "update plans.upgrade.cattle.io/afk-node-upgrade -n system-upgrade" "delete plans.upgrade.cattle.io/afk-node-upgrade -n system-upgrade" \
             "patch plans.upgrade.cattle.io/afk-node-upgrade --subresource=status -n system-upgrade" \
             "create jobs.batch -n system-upgrade" "delete jobs.batch -n system-upgrade" "get pods -n system-upgrade" \
             "create pods --subresource=exec -n system-upgrade" "get secrets -n system-upgrade" "list secrets -n system-upgrade" \
             "get configmaps -n system-upgrade" "patch deployments.apps -n system-upgrade" \
             "create plans.upgrade.cattle.io -n default" "list plans.upgrade.cattle.io -A" "patch nodes" "list nodes" \
             "get secrets -n afk-node-upgrader" "create serviceaccounts --subresource=token -n afk-node-upgrader" \
             "impersonate serviceaccounts" "create clusterroles.rbac.authorization.k8s.io" \
             "patch validatingadmissionpolicies.admissionregistration.k8s.io" \
             "escalate roles.rbac.authorization.k8s.io -n system-upgrade" "bind roles.rbac.authorization.k8s.io -n system-upgrade"; do
  ask "$never" no
done

if [ ${#bad[@]} -eq 0 ]; then
  echo "✓ the node upgrader: create Plans in system-upgrade, get and patch afk-node-upgrade and afk-node-reboot, nothing else"
else
  printf '✗ the node upgrader: %s\n' "${bad[@]}" >&2
  exit 1
fi
