#!/usr/bin/env bash
#
# Proves each part of the cluster-base bundle answers (AFK-807), with a
# throwaway of each in namespace afk-bundle-check, deleted on exit however it
# ends:
#   cert-manager      a staging certificate for bundle-check.<zone> over DNS-01,
#                     which needs the zone delegated and the identity federated
#   CloudNativePG     a one-instance cluster comes up Ready
#   External Secrets  an ExternalSecret syncs from a fake store
#   agent-sandbox     a Sandbox's pod runs
#   Envoy Gateway     a Gateway is Programmed (it holds a public IP until exit)
#   vcluster          the pinned chart starts a virtual cluster
#   terraform-deliverer  terraform-deliverer-check.sh (AFK-7826):
#                     afk-deliver-terraform holds what terraform-job.ts
#                     calls in each of AFK_TERRAFORM_JOB_NAMESPACES and
#                     nothing else asked of it (AFK-1938), the hub's server
#                     reaches no pod or Secret there or in each of
#                     AFK_TERRAFORM_STATE_NAMESPACES, by `kubectl auth
#                     can-i --as` each, and each job namespace refuses a
#                     privileged pod and a root one (server dry-runs, so
#                     nothing is made), as Pod Security's restricted
#                     profile does (AFK-2703)
#
#   deploy/cluster-base/check.sh <hub directory> [part…]     # all parts by default
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory> [part…]}" && pwd)"; shift
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
DNS_ZONE="$AFK_DNS_ZONE"
NS=afk-bundle-check
VC_NS=afk-bundle-check-vcluster
DIR="$(cd "$(dirname "$0")" && pwd)"
VCLUSTER_CHART_VERSION=$(sed -n 's/^export VCLUSTER_CHART_VERSION=//p' "$DIR/install.sh")
# shellcheck source=digests/check-images.sh
. "$DIR/digests/check-images.sh"
k() { kubectl --context "$CTX" "$@"; }
h() { helm --kube-context "$CTX" "$@"; }

PARTS=("$@")
[ ${#PARTS[@]} -eq 0 ] && PARTS=(cert-manager cnpg external-secrets agent-sandbox envoy-gateway vcluster terraform-deliverer)

cleanup() {
  h -n "$VC_NS" uninstall bundle-check >/dev/null 2>&1 || true
  k delete namespace "$NS" "$VC_NS" --ignore-not-found --wait=false >/dev/null
}
trap cleanup EXIT
k create namespace "$NS" --dry-run=client -o yaml | k apply -f - >/dev/null

failed=0
pass() { echo "✓ $1"; }
fail() { echo "✗ $1" >&2; failed=1; }

for part in "${PARTS[@]}"; do
  case "$part" in
  cert-manager)
    k -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: { name: bundle-check }
spec:
  secretName: bundle-check-tls
  dnsNames: ["bundle-check.$DNS_ZONE"]
  issuerRef: { kind: ClusterIssuer, name: letsencrypt-staging }
YAML
    if k -n "$NS" wait --for=condition=Ready certificate/bundle-check --timeout=10m >/dev/null; then
      pass "cert-manager: staging certificate for bundle-check.$DNS_ZONE issued over DNS-01"
    else
      k -n "$NS" describe challenges 2>/dev/null | tail -20 >&2
      fail "cert-manager: no certificate"
    fi ;;
  cnpg)
    k -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: { name: bundle-check }
spec:
  instances: 1
  storage: { size: 1Gi }
YAML
    sleep 5
    if k -n "$NS" wait --for=condition=Ready cluster/bundle-check --timeout=10m >/dev/null; then
      pass "CloudNativePG: a cluster came up Ready"
    else fail "CloudNativePG: cluster not Ready"; fi ;;
  external-secrets)
    k -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata: { name: bundle-check }
spec:
  provider:
    fake:
      data: [{ key: bundle-check, value: answers }]
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata: { name: bundle-check }
spec:
  refreshInterval: 1m
  secretStoreRef: { name: bundle-check, kind: SecretStore }
  target: { name: bundle-check }
  data: [{ secretKey: value, remoteRef: { key: bundle-check } }]
YAML
    if k -n "$NS" wait --for=condition=Ready externalsecret/bundle-check --timeout=2m >/dev/null \
      && [ "$(k -n "$NS" get secret bundle-check -o jsonpath='{.data.value}' | base64 -d)" = answers ]; then
      pass "External Secrets: synced a Secret from a store"
    else fail "External Secrets: nothing synced"; fi ;;
  agent-sandbox)
    k -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: agents.x-k8s.io/v1beta1
kind: Sandbox
metadata: { name: bundle-check }
spec:
  podTemplate:
    spec:
      containers:
        - name: main
          image: $CHECK_BUSYBOX_IMAGE
          command: ["sleep", "3600"]
          resources: { requests: { cpu: 10m, memory: 16Mi } }
YAML
    ok=0
    for _ in $(seq 1 60); do
      [ "$(k -n "$NS" get pod bundle-check -o jsonpath='{.status.phase}' 2>/dev/null)" = Running ] && { ok=1; break; }
      sleep 3
    done
    if [ $ok = 1 ]; then pass "agent-sandbox: a Sandbox's pod is Running"; else fail "agent-sandbox: no running pod"; fi ;;
  envoy-gateway)
    k -n "$NS" apply -f - >/dev/null <<YAML
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: { name: bundle-check }
spec:
  gatewayClassName: envoy
  listeners: [{ name: http, protocol: HTTP, port: 80 }]
YAML
    if k -n "$NS" wait --for=condition=Programmed gateway/bundle-check --timeout=5m >/dev/null; then
      pass "Envoy Gateway: a Gateway is Programmed at $(k -n "$NS" get gateway bundle-check -o jsonpath='{.status.addresses[0].value}')"
    else fail "Envoy Gateway: Gateway not Programmed"; fi ;;
  vcluster)
    h repo add loft https://charts.loft.sh >/dev/null 2>&1 || true
    h repo update loft >/dev/null
    if h upgrade --install bundle-check loft/vcluster --namespace "$VC_NS" --create-namespace \
         --version "$VCLUSTER_CHART_VERSION" --wait --timeout 10m >/dev/null; then
      pass "vcluster $VCLUSTER_CHART_VERSION: a virtual cluster started"
    else fail "vcluster: didn't start"; fi ;;
  terraform-deliverer)
    # Its own script (AFK-7826), which the bundle's install also runs in its
    # check mode after every delivery (AFK-10839).
    if ! "$DIR/terraform-deliverer-check.sh" "$INST"; then failed=1; fi ;;
  *) echo "unknown part: $part" >&2; exit 2 ;;
  esac
done
exit $failed
