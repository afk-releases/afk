#!/usr/bin/env bash
#
# What a cell's cluster carries beside the cell, where the cell has a cluster
# of its own (AFK-2147): a hub's cluster already has all of it from the
# cluster-base bundle, so a cell sharing that cluster needs none of this. A
# new cluster of its own starts with only its cloud's add-ons, and the cell
# chart's first install fails without these:
#   - first, where cell.env names AFK_IMAGE_MIRROR (AFK-2149), cluster-base's
#     image mirror: every pod's image on a registry the account's own
#     pull-through cache serves is pulled through it, so no node pulls from a
#     public registry;
#   - cert-manager, for the cell's own private CAs (its egress gateway's, its
#     Zot's) and nothing public: no ACME issuer, since no cell writes DNS;
#   - External Secrets, which reads each client's secrets from the hub's
#     OpenBao through the cell's agent;
#   - agent-sandbox, the Sandbox controller its clients' sessions run in, with
#     afk's label domain allowed on a claimed warm pod (AFK-962);
#   - on EKS alone, the Cluster Autoscaler, since an EKS node group doesn't
#     scale itself and the cell's pool starts at zero. It runs as
#     kube-system/cluster-autoscaler, whose Pod Identity association the
#     cell's Terraform makes (eks-cell), so nothing here names a role.
#
#   deploy/cell/base.sh <cell directory>   # against its cell.env's context
#
# The directory is an installation's cell, as deploy/cell/install.sh takes it.
# Its cell.env names the context (CELL_KUBE_CONTEXT) and the cloud
# (AFK_CLOUD, azure where unset, as in cluster-base's hub.env); on aws, the
# cluster (AFK_EKS_CLUSTER) and its Region (AFK_AWS_REGION). The controllers
# run on the always-on pool: on aws the eks-cluster module's
# afk.dev-squad.com/pool=system, elsewhere wherever the scheduler puts them,
# unless CELL_SYSTEM_SELECTOR names a node label as key=value.
#
# A person's command, run before the cell's first install and again after a
# version moves; it installs or upgrades idempotently. The versions are
# cluster-base's, read from its install.sh, so a hub and its cells run one
# set and an afk commit names both. Each chart and agent-sandbox's manifest
# is fetched first, from where a copy's sources list names it
# (deploy/copy/sources.json, or deploy/cell/sources.json for the Cluster
# Autoscaler, which no copy runs), and checked against the sha256 that list
# names before anything is applied (AFK-14781). Every image runs by digest:
# each chart with its values in cluster-base's digests/, and the controller
# through digests/agent-sandbox.sh's pin, as the bundle installs them.
set -euo pipefail

CELL="${1:?usage: $0 <cell directory>}"
case "$CELL" in */*) ;; *) [ -d "$CELL" ] || CELL="cells/$CELL" ;; esac
CELL="$(cd "$CELL" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$CELL/cell.env"
CTX="${CELL_KUBE_CONTEXT:?cell.env names no CELL_KUBE_CONTEXT}"
CLOUD="${AFK_CLOUD:-azure}"
case "$CLOUD" in azure|aws) ;; *) echo "cell.env: AFK_CLOUD is azure or aws, not $CLOUD" >&2; exit 2 ;; esac
SELECTOR="${CELL_SYSTEM_SELECTOR:-}"
if [ "$CLOUD" = aws ]; then
  EKS_CLUSTER="${AFK_EKS_CLUSTER:?cell.env names no AFK_EKS_CLUSTER}"
  AWS_REGION="${AFK_AWS_REGION:?cell.env names no AFK_AWS_REGION}"
  SELECTOR="${SELECTOR:-afk.dev-squad.com/pool=system}"
fi

if [ -n "${AFK_IMAGE_MIRROR:-}" ] && ! [[ "$AFK_IMAGE_MIRROR" =~ ^[a-z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "cell.env: AFK_IMAGE_MIRROR is a registry host, not $AFK_IMAGE_MIRROR" >&2
  exit 2
fi

# cluster-base's pins, read as its images.sh reads them.
eval "$(grep -E '^[A-Z_]+_VERSION=[^ ]+|^CLUSTER_AUTOSCALER_CHART=[^ ]+' "$DIR/../cluster-base/install.sh" | sed -E 's/[[:space:]]+#.*$//')"
: "${CERT_MANAGER_VERSION:?}" "${EXTERNAL_SECRETS_CHART_VERSION:?}" "${AGENT_SANDBOX_VERSION:?}" "${CLUSTER_AUTOSCALER_CHART:?}"
DIGESTS="$DIR/../cluster-base/digests"
# shellcheck source=../cluster-base/digests/agent-sandbox.sh
. "$DIGESTS/agent-sandbox.sh"

h() { helm --kube-context "$CTX" "$@"; }
k() { kubectl --context "$CTX" "$@"; }

SOURCES=("$DIR/../copy/sources.json" "$DIR/sources.json")
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
# fetch NAME: the file a sources list names NAME, from its URL into $WORK/NAME,
# refused unless it hashes to the sha256 the list names. NAME carries the
# version, so a version moved with no entry for it is refused too.
fetch() {
  local name=$1 entry url sha got
  entry=$(python3 -I - "$name" "${SOURCES[@]}" <<'PY'
import json, sys
for listed in sys.argv[2:]:
    for s in json.load(open(listed)):
        if s["name"] == sys.argv[1]:
            print(s["url"], s["sha256"])
            sys.exit()
sys.exit(f"✗ no sources list names {sys.argv[1]}: pin its sha256 in deploy/copy/sources.json or deploy/cell/sources.json (AFK-14781)")
PY
  )
  url=${entry% *} sha=${entry#* }
  case "$url" in
    oci://*)
      mkdir "$WORK/pull"
      helm pull "${url%:*}" --version "${url##*:}" -d "$WORK/pull" >/dev/null
      mv "$WORK"/pull/*.tgz "$WORK/$name" && rmdir "$WORK/pull" ;;
    *) curl -fsSL -o "$WORK/$name" "$url" ;;
  esac
  got=$( (if command -v sha256sum >/dev/null; then sha256sum "$WORK/$name"; else shasum -a 256 "$WORK/$name"; fi) | cut -d' ' -f1)
  [ "$got" = "$sha" ] || { echo "✗ $name hashes $got, not the $sha its sources list names (AFK-14781)" >&2; exit 1; }
}
fetch "cert-manager-$CERT_MANAGER_VERSION.tgz"
fetch "external-secrets-$EXTERNAL_SECRETS_CHART_VERSION.tgz"
fetch "sandbox-with-extensions-$AGENT_SANDBOX_VERSION.yaml"
if [ "$CLOUD" = aws ]; then fetch "cluster-autoscaler-$CLUSTER_AUTOSCALER_CHART.tgz"; fi
# The controller by its digest, read whole before anything is applied, since
# sandbox_digest refuses only once the manifest has passed through it.
SANDBOX=$(sandbox_digest < "$WORK/sandbox-with-extensions-$AGENT_SANDBOX_VERSION.yaml")

if [ -n "${AFK_IMAGE_MIRROR:-}" ]; then
  sed "s/{{mirror}}/$AFK_IMAGE_MIRROR/g" "$DIR/../cluster-base/image-mirror.yaml" | k apply --server-side -f - >/dev/null
  echo "✓ images through $AFK_IMAGE_MIRROR"
fi

# --set-string <prefix>nodeSelector.<key>=<value> for each prefix, where a
# selector is named.
on_system() {
  [ -n "$SELECTOR" ] || return 0
  local key="${SELECTOR%%=*}" value="${SELECTOR#*=}" p
  key="${key//./\\.}"
  for p in "$@"; do printf -- '--set-string\n%snodeSelector.%s=%s\n' "$p" "$key" "$value"; done
}
mapfile -t CM_NODES < <(on_system "" webhook. cainjector. startupapicheck.)
mapfile -t ESO_NODES < <(on_system "" webhook. certController.)
mapfile -t CA_NODES < <(on_system "")

h upgrade --install cert-manager "$WORK/cert-manager-$CERT_MANAGER_VERSION.tgz" \
  --namespace cert-manager --create-namespace -f "$DIGESTS/cert-manager.yaml" \
  --set crds.enabled=true ${CM_NODES[@]+"${CM_NODES[@]}"} --wait
echo "✓ cert-manager $CERT_MANAGER_VERSION (no public issuers)"

h upgrade --install external-secrets "$WORK/external-secrets-$EXTERNAL_SECRETS_CHART_VERSION.tgz" \
  --namespace external-secrets --create-namespace -f "$DIGESTS/external-secrets.yaml" \
  --set installCRDs=true ${ESO_NODES[@]+"${ESO_NODES[@]}"}
k -n external-secrets rollout status deployment/external-secrets-webhook --timeout=5m
echo "✓ External Secrets $EXTERNAL_SECRETS_CHART_VERSION"

# Server-side, as cluster-base applies it.
k apply --server-side -f - >/dev/null <<<"$SANDBOX"
k -n agent-sandbox-system rollout status deployment/agent-sandbox-controller --timeout=5m >/dev/null
# The controller reads the label domains once at start, so a change to them
# restarts it, and only a change.
SANDBOX_LABEL_DOMAINS=$'afk.dev-squad.com\nsandbox.users.io'
before=$(k -n agent-sandbox-system get configmap agent-sandbox-config -o jsonpath='{.data.allowed-label-domains}' 2>/dev/null || true)
k apply -f - >/dev/null <<YAML
apiVersion: v1
kind: ConfigMap
metadata:
  name: agent-sandbox-config
  namespace: agent-sandbox-system
data:
  allowed-label-domains: |
$(printf '%s\n' "$SANDBOX_LABEL_DOMAINS" | sed 's/^/    /')
YAML
if [ "$before" != "$SANDBOX_LABEL_DOMAINS" ]; then
  k -n agent-sandbox-system rollout restart deployment/agent-sandbox-controller >/dev/null
  k -n agent-sandbox-system rollout status deployment/agent-sandbox-controller --timeout=5m >/dev/null
fi
echo "✓ agent-sandbox $AGENT_SANDBOX_VERSION, labels under afk.dev-squad.com allowed"

if [ "$CLOUD" = aws ]; then
  h upgrade --install cluster-autoscaler "$WORK/cluster-autoscaler-$CLUSTER_AUTOSCALER_CHART.tgz" \
    --namespace kube-system --wait -f "$DIGESTS/cluster-autoscaler.yaml" \
    --set fullnameOverride=cluster-autoscaler --set rbac.serviceAccount.name=cluster-autoscaler \
    --set autoDiscovery.clusterName="$EKS_CLUSTER" --set awsRegion="$AWS_REGION" \
    ${CA_NODES[@]+"${CA_NODES[@]}"}
  echo "✓ the Cluster Autoscaler (chart $CLUSTER_AUTOSCALER_CHART)"
fi
