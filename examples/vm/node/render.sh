#!/usr/bin/env bash
#
# The one node's k3s and kubelet configuration (AFK-13694), written from
# node.env into a directory: install.sh writes them into the node's own
# places, and a kind copy starts k3s's image with them.
#
#   examples/vm/node/render.sh <node.env> <directory> [<min_free_kbytes>]
#
# <directory> gets:
#   config.yaml  k3s's server configuration (/etc/rancher/k3s/config.yaml):
#                Cilium is the CNI and replaces kube-proxy, so flannel,
#                k3s's network policy, kube-proxy, Traefik and ServiceLB are
#                off, and so are the parts the pack installs itself by digest
#                (CoreDNS), or leaves to the parts that own them (the Gateway
#                API's CRDs, which cluster-base's Envoy Gateway installs, and
#                RuntimeClasses for runtimes k3s finds, where Kata's installer
#                makes kata-vm-isolation), or doesn't run (local-path storage,
#                metrics-server, the Helm controller). The API server's service-account
#                issuer and its JWKS URL both come from AFK_VM_ISSUER.
#   kubelet.conf a drop-in for the kubelet's configuration
#                (/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/50-afk.conf),
#                read after k3s's own defaults: deploy/local's swap and qos
#                profile (deploy/local/up.sh), LimitedSwap, Memory QoS and
#                its eviction thresholds.
#
# The hard eviction threshold sits just below the kernel's
# vm.min_free_kbytes, as deploy/local's does: the node's own figure, or the
# one given, as a kind copy gives the copy's.
set -euo pipefail

ENV=${1:?usage: $0 <node.env> <directory> [<min_free_kbytes>]}
OUT=${2:?usage: $0 <node.env> <directory> [<min_free_kbytes>]}
MIN_FREE_KB=${3:-$(cat /proc/sys/vm/min_free_kbytes)}
# shellcheck disable=SC1090
. "$ENV"

ISSUER=${AFK_VM_ISSUER:?node.env names no AFK_VM_ISSUER}
THROTTLE=${AFK_VM_THROTTLE:-0.4}
# The issuer is the static website's primary endpoint exactly as Azure gives
# it, its trailing slash included: a federated credential matches the
# token's iss byte for byte.
[[ "$ISSUER" =~ ^https://[a-z0-9.-]+/$ ]] || { echo "node.env: AFK_VM_ISSUER is an https origin ending in /, not $ISSUER" >&2; exit 2; }
[[ "$THROTTLE" =~ ^(0\.[0-9]+|1(\.0+)?)$ ]] || { echo "node.env: AFK_VM_THROTTLE is a factor from 0 to 1, not $THROTTLE" >&2; exit 2; }
[[ "$MIN_FREE_KB" =~ ^[0-9]+$ ]] || { echo "min_free_kbytes is a number of KiB, not $MIN_FREE_KB" >&2; exit 2; }
HARD_KB=$((MIN_FREE_KB * 9 / 10))

mkdir -p "$OUT"
cat > "$OUT/config.yaml" <<CONFIG
# k3s on afk's one node (AFK-13694), written by examples/vm/node/render.sh.
write-kubeconfig-mode: "0600"
cluster-cidr: 10.244.0.0/16
service-cidr: 10.0.0.0/16
cluster-dns: 10.0.0.10
flannel-backend: none
disable-network-policy: true
disable-kube-proxy: true
disable-helm-controller: true
disable: [traefik, servicelb, local-storage, metrics-server, coredns, gateway-api-crd, runtimes]
secrets-encryption: true
pause-image: docker.io/rancher/mirrored-pause:3.10.2@sha256:f548e0e8e3dc1896ca956272154dde3314e8cc4fde0a57577ee9fa1c63f5baf4
kube-apiserver-arg:
  - service-account-issuer=$ISSUER
  - service-account-jwks-uri=${ISSUER}openid/v1/jwks
CONFIG

cat > "$OUT/kubelet.conf" <<KUBELET
# The kubelet on afk's one node (AFK-13694), written by
# examples/vm/node/render.sh: deploy/local's swap and qos profile. A pod
# swaps before it is evicted, and is evicted before the OOM killer comes;
# past memory.high a pod slows, and the hub moves a session stalled there.
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
failSwapOn: false
memorySwap:
  swapBehavior: LimitedSwap
featureGates:
  MemoryQoS: true
memoryThrottlingFactor: $THROTTLE
evictionHard:
  memory.available: "${HARD_KB}Ki"
  nodefs.available: "10%"
  nodefs.inodesFree: "5%"
  imagefs.available: "15%"
evictionSoft:
  memory.available: "524288Ki"
evictionSoftGracePeriod:
  memory.available: "1m30s"
KUBELET
echo "✓ $OUT/config.yaml and $OUT/kubelet.conf: issuer $ISSUER, hard eviction below ${HARD_KB}Ki, Memory QoS throttling at $THROTTLE"
