#!/usr/bin/env bash
#
# Lets a session's own kubectl identity read a namespace it writes in
# (AFK-2708): a namespace it made, an own product's environment, or its
# fenced one. Cluster-wide, `afk-session-<identity>` reads only cluster-scoped
# kinds, so what is in a namespace is read only where a RoleBinding puts it;
# this applies the one the cell's sessionsKube policy lets it write,
# `afk-session-<identity>-read`, of the reads role, to itself alone.
#
#   deploy/cell/sessions-kube-read.sh <context> <namespace>
#
# It applies server-side, since a client-side apply reads the binding first,
# which it can't yet, and waits until the read is granted.
set -euo pipefail

[ $# -eq 2 ] || { sed -n '10p' "$0" | sed 's/^# *//' >&2; exit 2; }
CTX=$1 NS=$2
k() { kubectl --context "$CTX" "$@"; }
SESSIONS=${SESSIONS_KUBE_NAMESPACE:-afk-sessions-kube}
WHO=$(k auth whoami -o jsonpath='{.status.userInfo.username}')
case "$WHO" in
  "system:serviceaccount:$SESSIONS:afk-session-"*) SA=${WHO#"system:serviceaccount:$SESSIONS:"} ;;
  *) echo "$CTX signs in as $WHO, not a session's identity: it needs no binding" >&2; exit 2 ;;
esac

k apply --server-side --field-manager=afk-sessions-kube-read -f - >/dev/null <<YAML
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: $SA-read
  namespace: $NS
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: afk-sessions-kube-read }
subjects:
  - { kind: ServiceAccount, name: $SA, namespace: $SESSIONS }
YAML
for _ in $(seq 30); do
  [ "$(k -n "$NS" auth can-i list pods 2>/dev/null)" = yes ] && { echo "$SA reads $NS"; exit 0; }
  sleep 1
done
echo "$SA's binding in $NS is made, but the read isn't granted after 30s" >&2
exit 1
