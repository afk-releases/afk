#!/usr/bin/env bash
#
# Makes a namespace of a session's own kubectl identity's (AFK-1933), with its
# egress held (AFK-4317): the namespace, marked as one the identity made; the
# NetworkPolicy `afk-sessions-egress`, without which the cell's sessionsKube
# policy refuses every pod there, letting a pod reach only its own
# namespace's pods and the cell's resolver, afk-dns; and the identity's own
# reads there (sessions-kube-read.sh). It prints the dnsConfig a pod there
# names, since the cluster's DNS is out of its reach, and the nodeSelector
# and tolerations that put it on the environments' placement (AFK-4916),
# which the cell's afk-sessions-kube-place refuses a pod without.
#
#   deploy/cell/sessions-kube-namespace.sh <context> <namespace>
#
# No pod there reaches the internet, the gateway or the cell's Zot. A tool a
# pod needs is fetched by the session itself, through its own gateway and
# under its own allow-list, and copied in: `kubectl cp ./cosign <ns>/<pod>:/tmp/`.
set -euo pipefail

[ $# -eq 2 ] || { sed -n '11p' "$0" | sed 's/^# *//' >&2; exit 2; }
CTX=$1 NS=$2
k() { kubectl --context "$CTX" "$@"; }
# The cell whose resolver the policy names: the one the fence's own rule says.
CELL=$(k get validatingadmissionpolicy afk-sessions-kube-egress -o jsonpath='{.spec.validations[0].expression}' \
  | sed -n 's/.*"kubernetes.io\/metadata.name": "\([^"]*\)".*/\1/p')
CELL=${CELL%%$'\n'*}
[ -n "$CELL" ] || { echo "$CTX has no afk-sessions-kube-egress policy naming a cell's resolver" >&2; exit 1; }

k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Namespace
metadata:
  name: $NS
  labels: { afk.dev-squad.com/made-by: afk-sessions-kube }
YAML
# Its reads first: an apply reads what is there before it writes.
"$(dirname "$0")/sessions-kube-read.sh" "$CTX" "$NS"
k apply -f - >/dev/null <<YAML
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: afk-sessions-egress
  namespace: $NS
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - podSelector: {}
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: $CELL } }
          podSelector: { matchLabels: { app: afk-dns } }
      ports:
        - { port: 5353, protocol: UDP }
        - { port: 5353, protocol: TCP }
YAML
DNS=$(k -n "$CELL" get service afk-dns -o jsonpath='{.spec.clusterIP}')
# Where a pod there runs: the placement the cell's own hold names, JSON, which YAML reads as it is.
SELECTOR=$(k get validatingadmissionpolicy afk-sessions-kube-place -o jsonpath='{.metadata.annotations.afk\.dev-squad\.com/node-selector}' 2>/dev/null || true)
TOLERATIONS=$(k get validatingadmissionpolicy afk-sessions-kube-place -o jsonpath='{.metadata.annotations.afk\.dev-squad\.com/tolerations}' 2>/dev/null || true)
cat <<YAML
# $NS is made, its egress held. Give each pod there:
dnsPolicy: None
dnsConfig:
  nameservers: [$DNS]
  searches: [$NS.svc.cluster.local, svc.cluster.local, cluster.local]
  options: [{ name: ndots, value: "5" }]
YAML
if [ -n "$SELECTOR" ]; then
  cat <<YAML
# Its placement (AFK-4916): where the cell places it, it is added for you; where not, name both.
nodeSelector: $SELECTOR
tolerations: $TOLERATIONS
YAML
fi
