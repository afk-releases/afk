#!/usr/bin/env bash
#
# The system components on afk's one node (AFK-13694), which only the
# bring-up or a person writes: run by the person at the bring-up, on the node,
# once node/install.sh has k3s answering, and before afk's cluster-base, hub
# and cell. Idempotent: run again after changing a pin here.
#
#   examples/vm/system/install.sh <system.env>
#
# In order:
#   namespaces   the system namespaces (namespaces.yaml), each one's default
#                service account mounting no token
#   cilium       the CNI and kube-proxy's replacement (cilium-values.yaml)
#   network      the door's and environments Gateway's addresses, and the
#                metadata endpoints refused to every pod outside the system
#                namespaces (network.yaml)
#   coredns      the cluster's DNS at 10.0.0.10 (coredns.yaml)
#   admission    the Security standard's terms for one node (admission.yaml)
#   upgrade      k3s's system-upgrade-controller and its Plan CRD
#                (system-upgrade-crd.yaml, system-upgrade.yaml), in the
#                namespace the namespaces step made (AFK-13696)
#   identity     the azure-workload-identity webhook, so a pod signs in to
#                Azure as a federated identity
#   disk         Azure's disk CSI driver, the VolumeSnapshot CRDs and the
#                snapshot controller, and managed-csi (storage.yaml)
#   topolvm      sessions' homes on the workshop disk's thin pool
#   kata         Kata Containers' runtime for evals, as kata-vm-isolation
#   binfmt       QEMU for arm64 (binfmt.yaml)
#   check        every pod in the system namespaces runs an image
#                components.json lists by digest
#
# AFK_VM_PARTS names a subset, in that order, as a kind copy runs those that
# need no Azure. The charts and manifests come from sources.json, each
# checked by its sha256: fetched, or from AFK_CHARTS_DIR where it holds them.
set -euo pipefail

ENV=${1:?usage: $0 <system.env>}
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$ENV"
export KUBECONFIG=${AFK_VM_KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}
PARTS=${AFK_VM_PARTS:-namespaces cilium network coredns admission upgrade identity disk topolvm kata binfmt check}
CELL=${AFK_VM_CELL:?system.env names no AFK_VM_CELL}
[[ "$CELL" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || { echo "system.env: AFK_VM_CELL is a cell's name, not $CELL" >&2; exit 2; }
SYSTEM_NAMESPACES="kube-system kube-public kube-node-lease kata-system topolvm-system azure-workload-identity-system afk-binfmt system-upgrade"

step() { printf '\n== %s (%s)\n' "$*" "$(date +%H:%M:%S)"; }
wants() { [[ " $PARTS " == *" $1 "* ]]; }
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# source <name>: the path of a file sources.json names, checked by its sha256.
source_file() {
  python3 -I - "$DIR/sources.json" "$1" "${AFK_CHARTS_DIR:-}" "$WORK" <<'PY'
import hashlib, json, os, subprocess, sys, urllib.request
listed, name, given, work = sys.argv[1:5]
s = next(s for s in json.load(open(listed)) if s["name"] == name)
path = os.path.join(given, name) if given and os.path.exists(os.path.join(given, name)) else os.path.join(work, name)
if not os.path.exists(path):
    if s["url"].startswith("oci://"):
        ref, _, version = s["url"].rpartition(":")
        subprocess.run(["helm", "pull", ref, "--version", version, "-d", work], check=True, stdout=subprocess.DEVNULL)
    else:
        urllib.request.urlretrieve(s["url"], path)
got = hashlib.sha256(open(path, "rb").read()).hexdigest()
if got != s["sha256"]:
    sys.exit(f"{name} hashes {got}, not the {s['sha256']} sources.json names")
print(path)
PY
}
fill() { sed -e "s|__CELL__|$CELL|g" -e "s|__DOOR_IP__|${AFK_VM_DOOR_IP:-}|g" -e "s|__ENVIRONMENTS_IP__|${AFK_VM_ENVIRONMENTS_IP:-}|g" -e "s|__VOLUMES_RG__|${AFK_VM_VOLUMES_RG:-}|g" "$1"; }

if wants namespaces; then
  step "The system namespaces"
  kubectl apply -f "$DIR/namespaces.yaml" >/dev/null
  for ns in $SYSTEM_NAMESPACES; do
    # Kubernetes makes a new namespace's default account a moment after it.
    kubectl -n "$ns" wait --for=create serviceaccount/default --timeout=2m >/dev/null
    kubectl -n "$ns" patch serviceaccount default -p '{"automountServiceAccountToken": false}' >/dev/null
  done
  echo "✓ $SYSTEM_NAMESPACES: each default service account mounts no token"
fi

if wants cilium; then
  step "Cilium"
  NODE_IP=${AFK_VM_NODE_IP:?system.env names no AFK_VM_NODE_IP}
  helm upgrade --install cilium "$(source_file cilium-1.20.5.tgz)" --namespace kube-system \
    -f "$DIR/cilium-values.yaml" --set k8sServiceHost="$NODE_IP" --wait --timeout 10m >/dev/null
  kubectl wait --for=condition=Ready node --all --timeout=5m >/dev/null
  echo "✓ Cilium 1.20.5, kube-proxy replaced, the L7 and DNS proxies on: $(kubectl -n kube-system get configmap cilium-config -o jsonpath='{.data.enable-l7-proxy}')"
fi

if wants network; then
  step "The entry's addresses and the metadata endpoints"
  : "${AFK_VM_DOOR_IP:?system.env names no AFK_VM_DOOR_IP}" "${AFK_VM_ENVIRONMENTS_IP:?system.env names no AFK_VM_ENVIRONMENTS_IP}"
  fill "$DIR/network.yaml" | kubectl apply -f - >/dev/null
  echo "✓ the door at $AFK_VM_DOOR_IP, the environments Gateway at $AFK_VM_ENVIRONMENTS_IP; 169.254.169.254 and 168.63.129.16 refused outside the system namespaces"
fi

if wants coredns; then
  step "CoreDNS"
  kubectl apply -f "$DIR/coredns.yaml" >/dev/null
  kubectl -n kube-system rollout status deployment/coredns --timeout=5m >/dev/null
  echo "✓ CoreDNS at 10.0.0.10"
fi

if wants admission; then
  step "Admission"
  fill "$DIR/admission.yaml" | kubectl apply -f - >/dev/null
  echo "✓ $(fill "$DIR/admission.yaml" | grep -c '^kind: .*AdmissionPolicy$') admission policies, for cell $CELL"
fi

if wants upgrade; then
  step "The upgrade controller"
  kubectl apply --server-side -f "$DIR/system-upgrade-crd.yaml" >/dev/null
  kubectl apply -f "$DIR/system-upgrade.yaml" >/dev/null
  kubectl -n system-upgrade rollout status deployment/system-upgrade-controller --timeout=5m >/dev/null
  echo "✓ system-upgrade-controller v0.21.1 and its Plan CRD"
fi

if wants identity; then
  step "The workload-identity webhook"
  python3 -I - "$(source_file azure-wi-webhook-v1.6.3.yaml)" "$DIR/components.json" "${AFK_VM_TENANT_ID:?system.env names no AFK_VM_TENANT_ID}" > "$WORK/identity.yaml" <<'PY'
import json, re, sys
text, listed, tenant = open(sys.argv[1]).read(), json.load(open(sys.argv[2])), sys.argv[3]
image = next(i for c in listed["components"] if c["name"] == "workload-identity-webhook" for i in c["images"])
text = text.replace(image.split("@")[0], image)
text = text.replace("${AZURE_ENVIRONMENT:-AzurePublicCloud}", "AzurePublicCloud").replace("${AZURE_TENANT_ID}", tenant)
# One copy on one node, so no disruption budget that a drain could never meet.
docs = [d for d in re.split(r"(?m)^---\n", text) if "kind: PodDisruptionBudget" not in d]
print("---\n".join(docs).replace("replicas: 2", "replicas: 1"))
PY
  kubectl apply -f "$WORK/identity.yaml" >/dev/null
  kubectl -n azure-workload-identity-system rollout status deployment/azure-wi-webhook-controller-manager --timeout=5m >/dev/null
  echo "✓ azure-workload-identity v1.6.3, for tenant $AFK_VM_TENANT_ID"
fi

if wants disk; then
  step "Azure's disk CSI driver and the snapshot controller"
  python3 -I - > "$WORK/cloud-config.json" <<PY
import json
print(json.dumps({
    "cloud": "AzurePublicCloud",
    "tenantId": "${AFK_VM_TENANT_ID:?}",
    "subscriptionId": "${AFK_VM_SUBSCRIPTION:?system.env names no AFK_VM_SUBSCRIPTION}",
    "location": "${AFK_VM_LOCATION:?system.env names no AFK_VM_LOCATION}",
    "resourceGroup": "${AFK_VM_RESOURCE_GROUP:?system.env names no AFK_VM_RESOURCE_GROUP}",
    "vmType": "standard",
    "useInstanceMetadata": True,
    "aadClientId": "${AFK_VM_DISK_CLIENT_ID:?system.env names no AFK_VM_DISK_CLIENT_ID}",
    "useFederatedWorkloadIdentityExtension": True,
    "aadFederatedTokenFile": "/var/run/secrets/azure/tokens/azure-identity-token",
}))
PY
  # Names, ids and a token file's path alone: nothing in it signs in.
  kubectl -n kube-system create secret generic azure-cloud-provider --from-file=cloud-config="$WORK/cloud-config.json" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  helm upgrade --install azuredisk-csi-driver "$(source_file azuredisk-csi-driver-1.36.3.tgz)" --namespace kube-system \
    -f "$DIR/azuredisk-values.yaml" --set workloadIdentity.clientID="$AFK_VM_DISK_CLIENT_ID" --wait --timeout 10m >/dev/null
  fill "$DIR/storage.yaml" | kubectl apply -f - >/dev/null
  echo "✓ disk.csi.azure.com 1.36.3 as $AFK_VM_DISK_CLIENT_ID, managed-csi and managed-csi-premium in $AFK_VM_VOLUMES_RG, and the VolumeSnapshot CRDs"
fi

if wants topolvm; then
  step "TopoLVM"
  helm upgrade --install topolvm "$(source_file topolvm-17.4.0.tgz)" --namespace topolvm-system \
    -f "$DIR/topolvm-values.yaml" --wait --timeout 10m >/dev/null
  echo "✓ topolvm-sessions, from thin pool afk/sessions"
fi

if wants kata; then
  step "Kata Containers"
  [ -e /dev/kvm ] || { echo "✗ the node has no /dev/kvm: Kata needs nested virtualisation, which a Trusted Launch VM lacks" >&2; exit 1; }
  helm upgrade --install kata-deploy "$(source_file kata-deploy-4.4.0.tgz)" --namespace kata-system \
    -f "$DIR/kata-values.yaml" --wait --timeout 20m >/dev/null
  kubectl get runtimeclass kata-vm-isolation >/dev/null
  echo "✓ Kata 4.4.0, RuntimeClass kata-vm-isolation ($(kubectl get runtimeclass kata-vm-isolation -o jsonpath='{.handler}'))"
fi

if wants binfmt; then
  step "binfmt"
  kubectl apply -f "$DIR/binfmt.yaml" >/dev/null
  kubectl -n afk-binfmt rollout status daemonset/binfmt --timeout=5m >/dev/null
  # The installer exits 0 whether or not the kernel took the registration.
  registered=$(kubectl -n afk-binfmt logs daemonset/binfmt -c install)
  grep -q '^installing: arm64 OK$' <<<"$registered" || { echo "✗ binfmt didn't register arm64: $registered" >&2; exit 1; }
  echo "✓ QEMU registered for arm64 alone"
fi

if wants check; then
  step "Every system pod's image, by digest"
  kubectl get pods -A -o json > "$WORK/pods.json"
  python3 -I - "$WORK/pods.json" "$DIR/components.json" "$SYSTEM_NAMESPACES" <<'PY'
import json, sys
pods, listed, system = json.load(open(sys.argv[1])), json.load(open(sys.argv[2])), sys.argv[3].split()
where = {i: c["namespace"] for c in listed["components"] for i in c["images"]}
bad = []
for p in pods["items"]:
    ns = p["metadata"]["namespace"]
    if ns not in system:
        continue
    spec = p["spec"]
    for c in spec.get("initContainers", []) + spec["containers"]:
        if c["image"] not in where:
            bad.append(f"{ns}/{p['metadata']['name']} {c['name']}: {c['image']} isn't in components.json")
if bad:
    sys.exit("✗ " + "\n✗ ".join(bad))
print(f"✓ every pod in {', '.join(system)} runs an image components.json lists by digest")
PY
fi
