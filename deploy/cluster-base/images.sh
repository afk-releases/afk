#!/usr/bin/env bash
#
# The images the cluster-base bundle runs at the versions install.sh pins
# (AFK-1196), written to src/lib/cluster-base-images.ts, which a hub's
# vulnerability monitor scans in a cell as `platform:<image>`. A hub's server
# reads no pods outside its own namespace, so this list stands in for the
# cluster's: rerun this after changing a version in install.sh, and the
# suite fails until you do.
#
#   deploy/cluster-base/images.sh
#
# It renders each chart with helm at its pinned version (with a helm home of
# its own, so your repos are untouched), reads agent-sandbox's manifest, and
# reads the Envoy proxy image Envoy Gateway runs by default from its source at
# that tag. The charts only an EKS hub runs, pinned as *_CHART, are listed
# apart (AFK-3005), for the monitor to scan where the hub's cloud is aws.
# Nothing is installed anywhere.
#
# Every image is listed by digest beside its tag (AFK-14146), rendered with
# the digests/ values and agent-sandbox's pin, as install.sh installs it. It
# renders everything a second time without them, and fails rather than write
# a list where an image has no digest, or where digests/ names an image or a
# tag the charts at these versions don't run, as after a version bump
# digests/ hasn't followed.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="$DIR/../../src/lib/cluster-base-images.ts"

PINS=$(grep -E '^(export )?[A-Z_]+_VERSION=[^ ]+' "$DIR/install.sh" | sed -E 's/^export //; s/[[:space:]]+#.*$//')
eval "$PINS"
EKS_PINS=$(grep -E '^[A-Z_]+_CHART=[^ ]+' "$DIR/install.sh" | sed -E 's/[[:space:]]+#.*$//')
eval "$EKS_PINS"
# shellcheck source=digests/agent-sandbox.sh
. "$DIR/digests/agent-sandbox.sh"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
export HELM_CACHE_HOME="$WORK/cache" HELM_CONFIG_HOME="$WORK/config" HELM_DATA_HOME="$WORK/data"
helm repo add jetstack https://charts.jetstack.io >/dev/null
helm repo add cnpg https://cloudnative-pg.github.io/charts >/dev/null
helm repo add external-secrets https://charts.external-secrets.io >/dev/null
helm repo add eks https://aws.github.io/eks-charts >/dev/null
helm repo add autoscaler https://kubernetes.github.io/autoscaler >/dev/null
helm repo update >/dev/null

# Every image a manifest names, in a container or in the env a controller
# starts its sidecars from (Barman Cloud's SIDECAR_IMAGE).
images() {
  grep -oE '(image|imageName|_IMAGE)["]?[:=] *"?[a-z0-9.-]+(/[a-zA-Z0-9._-]+)+(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?' \
    | sed -E 's/^[A-Za-z_]+"?[:=] *"?//'
}

# Each rendering, pinned as install.sh installs it, or plain: `digest FILE`
# passes a digests/ values file, and `sandbox` agent-sandbox's pin, where pinned.
PINNED=
digest() { [ -z "$PINNED" ] || echo "-f $1"; }
sandbox() { if [ -n "$PINNED" ]; then sandbox_digest; else cat; fi; }

bundle() {
  # shellcheck disable=SC2046
  {
    helm template cert-manager jetstack/cert-manager --version "$CERT_MANAGER_VERSION" -f "$DIR/cert-manager-values.yaml" $(digest "$DIR/digests/cert-manager.yaml") | images
    helm template cnpg cnpg/cloudnative-pg --version "$CNPG_CHART_VERSION" $(digest "$DIR/digests/cloudnative-pg.yaml") | images
    helm template barman-cloud cnpg/plugin-barman-cloud --version "$BARMAN_CLOUD_CHART_VERSION" $(digest "$DIR/digests/plugin-barman-cloud.yaml") | images
    helm template external-secrets external-secrets/external-secrets --version "$EXTERNAL_SECRETS_CHART_VERSION" --set installCRDs=true $(digest "$DIR/digests/external-secrets.yaml") | images
    curl -fsSL "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/$AGENT_SANDBOX_VERSION/sandbox-with-extensions.yaml" | sandbox | images
    helm template envoy-gateway oci://docker.io/envoyproxy/gateway-helm --version "$ENVOY_GATEWAY_VERSION" --skip-crds $(digest "$DIR/digests/gateway-helm.yaml") 2>/dev/null | images
    # A throwaway sandbox's proxy and mirror (AFK-3162), by digest in their manifest.
    images < "$DIR/sandbox-egress.yaml"
    # The proxies it starts for each Gateway, named in its code, not its chart.
    curl -fsSL "https://raw.githubusercontent.com/envoyproxy/gateway/$ENVOY_GATEWAY_VERSION/api/v1alpha1/shared_types.go" \
      | sed -nE 's/^[[:space:]]*DefaultEnvoyProxyImage = "([^"]+)".*/\1/p'
  } | sort -u
}

# On EKS alone, with what install.sh sets that a chart needs to render.
eks() {
  # shellcheck disable=SC2046
  {
    helm template aws-load-balancer-controller eks/aws-load-balancer-controller --version "$AWS_LB_CONTROLLER_CHART" \
      --set clusterName=afk --set region=eu-west-2 --set vpcId=vpc-0 $(digest "$DIR/digests/aws-load-balancer-controller.yaml") | images
    helm template cluster-autoscaler autoscaler/cluster-autoscaler --version "$CLUSTER_AUTOSCALER_CHART" \
      --set fullnameOverride=cluster-autoscaler --set autoDiscovery.clusterName=afk --set awsRegion=eu-west-2 \
      $(digest "$DIR/digests/cluster-autoscaler.yaml") | images
  } | sort -u
}

bundle > "$WORK/plain"
eks > "$WORK/eks-plain"
PINNED=1
bundle > "$WORK/images"
eks > "$WORK/eks-images"

[ -s "$WORK/images" ] && [ -s "$WORK/eks-images" ] || { echo "no images found: is helm signed in to nothing it needs?" >&2; exit 1; }
untagged=$(cat "$WORK/images" "$WORK/eks-images" | grep -v '@sha256:[0-9a-f]\{64\}$' || true)
if [ -n "$untagged" ]; then
  printf '✗ these images have no digest: name each in digests/ (AFK-14146)\n%s\n' "$untagged" >&2
  exit 1
fi
for list in images eks-images; do
  plain=plain; [ "$list" = images ] || plain=eks-plain
  if ! diff <(sed -E 's/@sha256:[0-9a-f]{64}$//' "$WORK/$plain" | sort -u) <(sed -E 's/@sha256:[0-9a-f]{64}$//' "$WORK/$list" | sort -u) >&2; then
    echo "✗ digests/ names an image or a tag the charts at these versions don't run (< what they run, > what digests/ makes them run): pin the digest of each image they name" >&2
    exit 1
  fi
done

{
  echo "// Generated by deploy/cluster-base/images.sh (AFK-1196): rerun it after changing a version in install.sh or a digest in digests/."
  echo ""
  echo "/** The versions deploy/cluster-base/install.sh pinned when this list was made. */"
  echo "export const CLUSTER_BASE_PINS: Record<string, string> = {"
  printf '%s\n' "$PINS" | sed -E 's/^([A-Z_]+)=(.*)$/  \1: "\2",/'
  echo "};"
  echo ""
  echo "/** Every image the bundle runs at those versions, by digest (AFK-14146), as its charts and manifests name them. */"
  echo "export const CLUSTER_BASE_IMAGES: string[] = ["
  sed -E 's/^(.*)$/  "\1",/' "$WORK/images"
  echo "];"
  echo ""
  echo "/** The versions of the charts install.sh runs on EKS alone (AFK-3005). */"
  echo "export const CLUSTER_BASE_EKS_PINS: Record<string, string> = {"
  printf '%s\n' "$EKS_PINS" | sed -E 's/^([A-Z_]+)=(.*)$/  \1: "\2",/'
  echo "};"
  echo ""
  echo "/** Every image the bundle runs on EKS alone, at those versions. */"
  echo "export const CLUSTER_BASE_EKS_IMAGES: string[] = ["
  sed -E 's/^(.*)$/  "\1",/' "$WORK/eks-images"
  echo "];"
} > "$OUT"
echo "✓ $(wc -l < "$WORK/images" | tr -d ' ') images, and $(wc -l < "$WORK/eks-images" | tr -d ' ') on EKS alone → src/lib/cluster-base-images.ts"
