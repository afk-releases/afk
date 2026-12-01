#!/usr/bin/env bash
#
# The leader goes last (AFK-5470). A rolling update of afk-hub stops its old
# pods in the order the ReplicaSet ranks them, and with two old servers of
# about the same age it took the leader first at about one install in three:
# the old standby then took the lease, led the release being replaced until
# the rollout stopped it too, and the board met two handovers for one
# install. So before the release, install.sh has this mark the pod the door's
# slice names (the leader, leader-slice.ts) with a high
# controller.kubernetes.io/pod-deletion-cost and clear it on the other
# servers: the ReplicaSet scales down the cheaper pod first, the old standby,
# under either strategy the chart rolls with, and the lease passes once, from
# the old leader to a new standby.
#
#   deploy/hub/lead-last.sh <kube context> [namespace]
#
# Best effort: it never fails, and never holds a delivery. Where it can't
# mark the leader (a first install, one replica, a server stopped first, a
# pod gone between the read and the patch) it says so and the rollout
# chooses as it always did. A mark outlives no rollout, since it goes with
# the old pods.
set -uo pipefail

CTX="${1:?usage: $0 <kube context> [namespace]}"
NS="${2:-afk}"
COST=1000
KEY=controller.kubernetes.io/pod-deletion-cost
k() { kubectl --context "$CTX" -n "$NS" "$@"; }
skip() {
  echo "lead-last: $1, so the rollout chooses which server goes first"
  exit 0
}

LEADER=$(k get endpointslice afk-hub-leader -o jsonpath='{.endpoints[0].targetRef.name}' 2>/dev/null) \
  || skip "the door's slice couldn't be read"
[ -n "$LEADER" ] || skip "the door's slice names no server"
PODS=$(k get pods -l app=afk-hub -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null) \
  || skip "the servers' pods couldn't be listed"
grep -qxF "$LEADER" <<< "$PODS" || skip "the leader $LEADER isn't running"

k annotate pod "$LEADER" "$KEY=$COST" --overwrite >/dev/null 2>&1 \
  || skip "the leader $LEADER couldn't be marked"
echo "lead-last: marked the leader $LEADER ($KEY=$COST), so it goes last"
while IFS= read -r p; do
  [ -n "$p" ] && [ "$p" != "$LEADER" ] || continue
  if k annotate pod "$p" "$KEY-" >/dev/null 2>&1; then
    echo "lead-last: cleared $p, so it goes first"
  else
    echo "lead-last: $p couldn't be cleared"
  fi
done <<< "$PODS"
exit 0
