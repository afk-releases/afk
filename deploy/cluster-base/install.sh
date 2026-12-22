#!/usr/bin/env bash
#
# The cluster-base bundle on a hub's AKS cluster (AFK-807): the operators the
# hub chart (AFK-810), the cell chart (AFK-811) and environments (AFK-814)
# build on. Idempotent: rerun after changing a version here. The versions are
# pinned in this file, so an afk commit names the bundle exactly.
#
#   deploy/cluster-base/install.sh <hub directory>   # against its hub.env's context
#   deploy/cluster-base/check.sh <hub directory>     # proves each part answers
#
# The directory is an installation's hub (AFK-1049), as deploy/hub/install.sh
# takes it: its hub.env names the context, the subscription, the resource
# groups, the DNS zone and cert-manager's identity.
#
# Once installed, the bundle changes only by delivery (AFK-906): afk's
# hub-bundle target runs this script at the delivered commit, first with
# AFK_DELIVERY_MODE=diff for the change set, then to apply it. Run directly
# against a cluster that already has it, it refuses (../delivery.sh). Its
# check mode (AFK_DELIVERY_MODE=check, AFK-10839) renders nothing and reads
# what the bundle's identities reach; afk's verify runs it after every
# delivery, one that changed nothing included.
#
# Always against the named context, never the current one. It calls no `az`:
# cert-manager's identity is in hub.env by client id (AFK-1932), so a
# delivery can run it inside the hub's own cluster as the target's deliverer
# (deliverer.yaml). Run by hand, reaching the cluster takes the user's `az
# login` and kubelogin (see "Dev Squad's AFK").
#
# On EKS (AFK-2143), hub.env says AFK_CLOUD=aws and names, by value, what the
# installation's AWS roots made: the cluster (AFK_EKS_CLUSTER), its Region
# (AFK_AWS_REGION) and VPC (AFK_VPC_ID), and the hub's Route 53 zone
# (AFK_DNS_ZONE, AFK_HOSTED_ZONE_ID). cert-manager then answers DNS-01 in
# Route 53 as its EKS Pod Identity role (cluster-issuers-aws.yaml), and the
# AWS Load Balancer Controller comes first, for the door's NLB, with the
# Cluster Autoscaler beside it. Unset, it is Azure.
#
# Off Azure (deploy/local, AFK-1427), a hub.env naming AFK_CLUSTER_ISSUERS
# gives cert-manager's ClusterIssuers itself, a manifest in the hub
# directory, applied in place of the Azure DNS-01 pair: no `az` is called and
# no zone is needed. Unset, as on Azure, everything below is as it was.
#
# Installs, in dependency order:
#   the image       where hub.env names AFK_IMAGE_MIRROR (AFK-2149): every pod's
#   mirror          image on Docker Hub, ghcr.io, quay.io, registry.k8s.io or
#                   public ECR pulled through that registry, the account's own
#                   ECR pull-through cache (image-mirror.yaml)
#   cert-manager      certificates; DNS-01 against the hub's Azure DNS zone as
#                     the hub.env's managed identity AFK_CERT_MANAGER_CLIENT_ID, through
#                     workload identity. ClusterIssuers letsencrypt and
#                     letsencrypt-staging
#   the AWS Load      on EKS alone: Services of class service.k8s.aws/nlb as
#   Balancer          NLBs, the door's among them, as its Pod Identity role
#   Controller
#   the Cluster       on EKS alone: each node group's size, scaling from zero,
#   Autoscaler        found by the cluster's tags, as its Pod Identity role
#   CloudNativePG     the Postgres operator, and its Barman Cloud plugin
#   External Secrets  syncs Secrets from the hub's OpenBao (AFK-810/811)
#   agent-sandbox     the Sandbox controller sessions run in (AFK-639), with
#                     afk's label domain allowed on a claimed warm pod (AFK-962)
#   Envoy Gateway     the front door's controller (AFK-810): the Gateway API,
#                     with OIDC and JWT in SecurityPolicy. GatewayClass `envoy`
#   vcluster          nothing cluster-wide: environments that change
#                     cluster-level things install its chart at the version
#                     pinned here (AFK-814). check.sh proves one starts.
#   its deliverer     the service account the bundle's own delivery acts as
#                     (deliverer.yaml, AFK-1932)
#   the deliverers'   where hub.env says AFK_DELIVERERS_MINTED=true, a Role
#   minters           letting the hub's server mint each deliverer here an
#                     hour's token (deliverer-minter.yaml, AFK-2443); where it
#                     says AFK_DELIVERER_TOKENS=false, no deliverer keeps a
#                     long-lived token Secret
#   the cell          where hub.env says AFK_CELL_DELIVERER=true, as where
#   deliverer         cells share the hub's cluster: the service account each
#                     cell's fence delivery acts as (../cell/deliverer.yaml,
#                     AFK-3584)
#   the terraform     the service account a delivery of the hub's Terraform
#   deliverer         roots acts as (terraform-deliverer.yaml, AFK-1938), with
#                     a Role in each job namespace hub.env's
#                     AFK_TERRAFORM_JOB_NAMESPACES names, and none elsewhere:
#                     one in a namespace it no longer names is removed. The
#                     check mode's terraform-deliverer-check.sh reads what it
#                     and the hub's server reach there and in each of
#                     AFK_TERRAFORM_STATE_NAMESPACES (AFK-7826, AFK-10839)
#   the throwaway     each AFK_THROWAWAY_NAMESPACES namespace held to its own
#   sandboxes' fences egress proxy and provider mirror (sandbox-egress.yaml,
#                     AFK-3162)
#   afk-pg's disk     get on nodes/stats for the hub chart's afk-pg-disk
#   reader            (pg-disk-reader.yaml, AFK-2740)
#   the hub's         get on persistentvolumes for afk-deliver-hub, so a hub
#   deliverer's       delivery's change set reads whether a dropped claim's
#   volumes           volume goes too (hub-deliverer-volumes.yaml, AFK-7984),
#                     and get and list on volumeattachments, so a grow waits
#                     for a disk to detach (AFK-9571)
#   the staging       where hub.env says AFK_STAGING_READER=true: a read-only
#   reader            identity, and the minter of its two-hour tokens
#                     (staging-reader.yaml, AFK-7223), and the soak's
#                     restarter, which may restart afk-hub alone
#                     (staging-restarter.yaml, AFK-5517)
#   afk-pg's backup   where hub.env says AFK_PG_BACKUP_TAKER=true: the
#   taker             identity afk's take-base-backup tool makes afk-pg's
#                     Backups as, with its minter and its admission policy
#                     (pg-backup-taker.yaml, AFK-12382)
#   afk-pg's replica  where hub.env says AFK_PG_REPLICA_TOOLS=true: the
#   tools             identities afk's restart-pg-replica and remake-pg-slot
#                     tools run as, with their minters and the slot keeper's
#                     admission policy (pg-replica-tools.yaml, AFK-14112)
#   the node          where hub.env says AFK_NODE_UPGRADER=true, on a one-node
#   upgrader          installation: the identity a delivery to the node's
#                     target writes k3s's upgrade Plans as, with its minter and
#                     the policies holding every Plan to its two
#                     (node-upgrader.yaml, AFK-13696)
#   afk-home's        on AKS, the VolumeSnapshotClass afk-home-snapshots the hub
#   snapshot class    chart's afk-home snapshots name (home-snapshot-class.yaml,
#                     AFK-4954)
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory>, an installation hub/ holding hub.env}" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
CLOUD="${AFK_CLOUD:-azure}"
case "$CLOUD" in azure|aws) ;; *) echo "hub.env: AFK_CLOUD is azure or aws, not $CLOUD" >&2; exit 2 ;; esac
# Where the hub's identities and zone are (the bootstrap and hub roots).
ISSUERS="${AFK_CLUSTER_ISSUERS:-}"
if [ "$CLOUD" = aws ]; then
  AWS_REGION="${AFK_AWS_REGION:?hub.env names no AFK_AWS_REGION}"
  EKS_CLUSTER="${AFK_EKS_CLUSTER:?hub.env names no AFK_EKS_CLUSTER}"
  VPC_ID="${AFK_VPC_ID:?hub.env names no AFK_VPC_ID}"
  if [ -z "$ISSUERS" ]; then
    DNS_ZONE="${AFK_DNS_ZONE:?hub.env names no AFK_DNS_ZONE}"
    HOSTED_ZONE_ID="${AFK_HOSTED_ZONE_ID:?hub.env names no AFK_HOSTED_ZONE_ID}"
  fi
elif [ -z "$ISSUERS" ]; then
  HUB_RG="$AFK_HUB_RG"
  DNS_ZONE="$AFK_DNS_ZONE"
  # cert-manager's identity by client id (AFK-1932): no `az` looks it up.
  CERT_MANAGER_CLIENT_ID="${AFK_CERT_MANAGER_CLIENT_ID:?hub.env names no AFK_CERT_MANAGER_CLIENT_ID}"
  SUBSCRIPTION_ID="$AFK_SUBSCRIPTION"
fi

CERT_MANAGER_VERSION=v1.21.3
CNPG_CHART_VERSION=0.29.2          # operator 1.30.2
BARMAN_CLOUD_CHART_VERSION=0.9.0   # plugin v0.16.0
EXTERNAL_SECRETS_CHART_VERSION=2.15.0
# Its API still changes weekly: move this on purpose, and read the release
# notes first.
AGENT_SANDBOX_VERSION=v1.0.13
ENVOY_GATEWAY_VERSION=v1.9.5
# On EKS alone (AFK-2143). Named *_CHART, not *_VERSION: images.sh lists
# what every hub runs from the *_VERSION pins, and what only an EKS hub runs
# from these, which the hub's vulnerability monitor scans on aws (AFK-3005).
AWS_LB_CONTROLLER_CHART=3.6.2    # controller v3.6.2
CLUSTER_AUTOSCALER_CHART=9.59.0  # autoscaler v1.35.0
export VCLUSTER_CHART_VERSION=0.37.8

DIR="$(cd "$(dirname "$0")" && pwd)"
k() { kubectl --context "$CTX" "$@"; }
h() { helm --kube-context "$CTX" "$@"; }
# shellcheck source=../delivery.sh
. "$DIR/../delivery.sh"
# Every image the bundle runs, by digest beside its version (AFK-14146):
# digests/ holds a values file for each chart, and agent-sandbox's pin.
# Rerun images.sh after changing one, as after a version.
# shellcheck source=digests/agent-sandbox.sh
. "$DIR/digests/agent-sandbox.sh"

# The check mode (AFK-10839): afk's verify runs it once nothing is left to
# change, after every delivery, one whose change set read empty and so
# applied nothing included. It renders nothing, and reads, as the bundle's
# deliverer, so no session impersonates either and no person runs it, what
# the terraform deliverer and the hub's server reach in the Terraform roots'
# namespaces and that the deliverer has no Job in each namespace the judged
# delivery's sweep took its Role from (terraform-deliverer-check.sh,
# AFK-7826), and, where hub.env says AFK_STAGING_READER=true, what the soak's
# restarter may do (staging-restarter-check.sh, AFK-5517), and, where it
# says AFK_PG_BACKUP_TAKER=true, what afk-pg's backup taker may do
# (pg-backup-taker-check.sh, AFK-12382), and, where it says
# AFK_PG_REPLICA_TOOLS=true, what afk-pg's replica restarter and slot keeper
# may do (pg-replica-tools-check.sh, AFK-14112), and, where it says
# AFK_NODE_UPGRADER=true, what the node upgrader may do
# (node-upgrader-check.sh, AFK-13696). Every answer goes
# in the delivery's output, and a wrong one fails the delivery.
if checking; then
  swept=()
  while read -r ns what; do
    case "$what" in Role/afk-deliver-terraform|RoleBinding/afk-deliver-terraform) ;; *) continue ;; esac
    [[ " ${swept[*]-} " == *" $ns "* ]] || swept+=("$ns")
  done <<< "${AFK_DELIVERY_REMOVES:-}"
  if [ -n "${AFK_TERRAFORM_JOB_NAMESPACES:-}${AFK_TERRAFORM_STATE_NAMESPACES:-}${swept[*]-}" ]; then
    "$DIR/terraform-deliverer-check.sh" "$INST" ${swept[@]+"${swept[@]}"}
  else
    echo "· the terraform deliverer: hub.env names no job or state namespace and the delivery removed no Role, so there is nothing to read"
  fi
  if [ "${AFK_STAGING_READER:-}" = true ]; then
    # Not found reads empty; a failed read fails the check.
    hub_ns=$(k get namespace afk --ignore-not-found -o name)
    if [ -n "$hub_ns" ]; then
      "$DIR/staging-restarter-check.sh" "$CTX"
    else
      echo "· no namespace afk yet, so the soak's restarter has no Role to read"
    fi
  fi
  if [ "${AFK_PG_BACKUP_TAKER:-}" = true ]; then
    hub_ns=$(k get namespace afk --ignore-not-found -o name)
    if [ -n "$hub_ns" ]; then
      "$DIR/pg-backup-taker-check.sh" "$CTX"
    else
      echo "· no namespace afk yet, so afk-pg's backup taker has no Role to read"
    fi
  fi
  if [ "${AFK_PG_REPLICA_TOOLS:-}" = true ]; then
    hub_ns=$(k get namespace afk --ignore-not-found -o name)
    if [ -n "$hub_ns" ]; then
      "$DIR/pg-replica-tools-check.sh" "$CTX"
    else
      echo "· no namespace afk yet, so afk-pg's replica tools have no Role to read"
    fi
  fi
  if [ "${AFK_NODE_UPGRADER:-}" = true ]; then
    upgrade_ns=$(k get namespace system-upgrade --ignore-not-found -o name)
    if [ -n "$upgrade_ns" ]; then
      "$DIR/node-upgrader-check.sh" "$CTX"
    else
      echo "· no namespace system-upgrade yet, so the node upgrader has no Role to read"
    fi
  fi
  exit 0
fi

refuse_direct cert-manager

if [ -n "${AFK_IMAGE_MIRROR:-}" ] && ! [[ "$AFK_IMAGE_MIRROR" =~ ^[a-z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "hub.env: AFK_IMAGE_MIRROR is a registry host, not $AFK_IMAGE_MIRROR" >&2
  exit 2
fi

# Each chart and agent-sandbox's manifest, fetched before anything is applied
# by ../copy/sources.sh's fetch_source: from AFK_CHARTS_DIR where it names a
# directory, so a full copy's install (AFK-3161), which reaches its own
# cluster alone, fetches nothing, and otherwise from where a sources list
# names it (../copy/sources.json, or sources.json here for the charts only an
# EKS hub runs), each refused unless it hashes to the sha256 its list names
# (AFK-14793). The rest runs in the directory they were fetched into, so
# chart() sets CHART to the fetched file by its name alone, which a
# delivery's change set prints the same on every run, with the version its
# release's line names.
# shellcheck source=../copy/sources.sh
. "$DIR/../copy/sources.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
fetch() { fetch_source "$WORK" "$1" "$DIR/../copy/sources.json" "$DIR/sources.json"; }
chart() { # VERSION FILE
  CHART=("$2" --version "$1")
}
fetch "cert-manager-$CERT_MANAGER_VERSION.tgz"
fetch "cloudnative-pg-$CNPG_CHART_VERSION.tgz"
fetch "plugin-barman-cloud-$BARMAN_CLOUD_CHART_VERSION.tgz"
fetch "external-secrets-$EXTERNAL_SECRETS_CHART_VERSION.tgz"
fetch "sandbox-with-extensions-$AGENT_SANDBOX_VERSION.yaml"
fetch "gateway-crds-helm-$ENVOY_GATEWAY_VERSION.tgz"
fetch "gateway-helm-$ENVOY_GATEWAY_VERSION.tgz"
if [ "$CLOUD" = aws ]; then
  fetch "aws-load-balancer-controller-$AWS_LB_CONTROLLER_CHART.tgz"
  fetch "cluster-autoscaler-$CLUSTER_AUTOSCALER_CHART.tgz"
fi
cd "$WORK"

# The hub's own parts' PriorityClass (AFK-2626), before anything names it.
manifest < "$DIR/priority-class.yaml"
echo "✓ PriorityClass afk-platform"

# Step ② (AFK-2149): where hub.env names AFK_IMAGE_MIRROR, the account's own
# pull-through cache, every pod's image on a registry it serves is pulled
# through it (image-mirror.yaml), before any chart here makes a pod.
if [ -n "${AFK_IMAGE_MIRROR:-}" ]; then
  sed "s/{{mirror}}/$AFK_IMAGE_MIRROR/g" "$DIR/image-mirror.yaml" | manifest
  echo "✓ images through $AFK_IMAGE_MIRROR"
fi

# The bundle's parts beside the hub's own (AFK-6631): the operators, Envoy
# Gateway's controller and the Sandbox controller run in afk-platform, so no
# session or cell part preempts them on a node they share.
CLASS_CERT_MANAGER=(--set global.priorityClassName=afk-platform)
CLASS_CNPG=(--set priorityClassName=afk-platform)
CLASS_EXTERNAL_SECRETS=(--set priorityClassName=afk-platform --set webhook.priorityClassName=afk-platform
  --set certController.priorityClassName=afk-platform)
CLASS_ENVOY=(--set deployment.priorityClassName=afk-platform)
sandbox_class() {
  awk '{ print } /^      serviceAccountName: agent-sandbox-controller$/ { print "      priorityClassName: afk-platform" }'
}

# cert-manager, federated to its identity: the pod label asks the webhook for
# the token, and the issuer names the identity's client id.
# Every release here upgrades client-side (--server-side=false), as a cell's
# do: AKS's admissionsenforcer adds its own expression to each webhook's
# namespaceSelector, and a server-side upgrade then conflicts on that field
# and fails, as hub-bundle's first applying delivery did (AFK-962, 18 Oct).
CERT_MANAGER_VALUES="$DIR/cert-manager-values.yaml"
[ "$CLOUD" = aws ] && CERT_MANAGER_VALUES="$DIR/cert-manager-values-aws.yaml"
chart "$CERT_MANAGER_VERSION" "cert-manager-$CERT_MANAGER_VERSION.tgz"
release cert-manager cert-manager "${CHART[@]}" --server-side=false \
  --create-namespace -f "$CERT_MANAGER_VALUES" -f "$DIR/digests/cert-manager.yaml" --wait \
  ${CLASS_CERT_MANAGER[@]+"${CLASS_CERT_MANAGER[@]}"}
if [ -n "$ISSUERS" ]; then
  manifest < "$INST/$ISSUERS"
  echo "✓ cert-manager $CERT_MANAGER_VERSION, the installation's own issuers ($ISSUERS)"
elif [ "$CLOUD" = aws ]; then
  sed -e "s/{{zone}}/$DNS_ZONE/" -e "s/{{hostedZoneId}}/$HOSTED_ZONE_ID/" -e "s/{{region}}/$AWS_REGION/" \
    "$DIR/cluster-issuers-aws.yaml" | manifest
  echo "✓ cert-manager $CERT_MANAGER_VERSION, DNS-01 on $DNS_ZONE in Route 53"
else
  sed -e "s/{{clientId}}/$CERT_MANAGER_CLIENT_ID/" -e "s/{{subscriptionId}}/$SUBSCRIPTION_ID/" \
    -e "s/{{resourceGroup}}/$HUB_RG/" -e "s/{{zone}}/$DNS_ZONE/" \
    "$DIR/cluster-issuers.yaml" | manifest
  echo "✓ cert-manager $CERT_MANAGER_VERSION, DNS-01 on $DNS_ZONE"
fi

# The AWS Load Balancer Controller (AFK-2143), on EKS alone, before anything
# asks for an NLB: the door's Service is one. Its CRDs ship in the chart's
# crds/, which Helm installs once and never upgrades, so they are applied as
# a manifest, as Envoy Gateway's are below. Its identity is the Pod Identity
# association the installation's Terraform makes for
# kube-system/aws-load-balancer-controller, so nothing here names a role.
# The chart makes its webhook's certificate with genCA unless it finds the
# live Secret, so it keeps that Secret (keepTLSSecret) and renders its diff
# against the cluster (--lookup): rendered fresh, the Secret and both
# webhooks' caBundles read as changed after every install (AFK-4900). It
# makes no IngressClass: the hub has no ALB Ingress, and the chart renders
# the class as one `kind: List`, which the cluster never holds.
if [ "$CLOUD" = aws ]; then
  chart "$AWS_LB_CONTROLLER_CHART" "aws-load-balancer-controller-$AWS_LB_CONTROLLER_CHART.tgz"
  h show crds "${CHART[0]}" | manifest --server-side --force-conflicts
  release aws-load-balancer-controller kube-system "${CHART[@]}" --lookup --server-side=false \
    --skip-crds --wait \
    --set clusterName="$EKS_CLUSTER" --set region="$AWS_REGION" --set vpcId="$VPC_ID" \
    --set serviceAccount.name=aws-load-balancer-controller \
    --set keepTLSSecret=true --set createIngressClassResource=false \
    -f "$DIR/digests/aws-load-balancer-controller.yaml"
  echo "✓ the AWS Load Balancer Controller (chart $AWS_LB_CONTROLLER_CHART)"

  # The Cluster Autoscaler (AFK-2143): EKS's node groups don't scale
  # themselves, so a pool at zero, a cell's burst pool among them, gets a node
  # only through it. It finds the groups by the tags the installation's
  # Terraform puts on them (k8s.io/cluster-autoscaler/enabled and
  # k8s.io/cluster-autoscaler/<cluster>), with the node templates a scale from
  # zero reads. As kube-system/cluster-autoscaler, whose Pod Identity
  # association the installation's Terraform makes, so nothing here names a role.
  chart "$CLUSTER_AUTOSCALER_CHART" "cluster-autoscaler-$CLUSTER_AUTOSCALER_CHART.tgz"
  release cluster-autoscaler kube-system "${CHART[@]}" --server-side=false --wait \
    --set fullnameOverride=cluster-autoscaler --set rbac.serviceAccount.name=cluster-autoscaler \
    --set autoDiscovery.clusterName="$EKS_CLUSTER" --set awsRegion="$AWS_REGION" \
    -f "$DIR/digests/cluster-autoscaler.yaml"
  echo "✓ the Cluster Autoscaler (chart $CLUSTER_AUTOSCALER_CHART)"
fi

# Where afk-image-mirror rewrites afk-pg's pods (AFK-2149), the operator
# and the plugin name their images through the same cache: the operator
# remakes an instance whose bootstrap image isn't its own, and would remake
# afk-pg-1 without end.
MIRROR_CNPG=() MIRROR_BARMAN=()
if [ -n "${AFK_IMAGE_MIRROR:-}" ]; then
  MIRROR_CNPG=(--set "image.repository=$AFK_IMAGE_MIRROR/github/cloudnative-pg/cloudnative-pg")
  MIRROR_BARMAN=(--set "image.registry=$AFK_IMAGE_MIRROR/github" --set "sidecarImage.registry=$AFK_IMAGE_MIRROR/github")
fi
chart "$CNPG_CHART_VERSION" "cloudnative-pg-$CNPG_CHART_VERSION.tgz"
release cnpg cnpg-system "${CHART[@]}" --server-side=false \
  --create-namespace -f "$DIR/digests/cloudnative-pg.yaml" ${MIRROR_CNPG[@]+"${MIRROR_CNPG[@]}"} \
  --wait ${CLASS_CNPG[@]+"${CLASS_CNPG[@]}"}
chart "$BARMAN_CLOUD_CHART_VERSION" "plugin-barman-cloud-$BARMAN_CLOUD_CHART_VERSION.tgz"
release barman-cloud cnpg-system "${CHART[@]}" --server-side=false \
  -f "$DIR/digests/plugin-barman-cloud.yaml" ${MIRROR_BARMAN[@]+"${MIRROR_BARMAN[@]}"} \
  --wait ${CLASS_CNPG[@]+"${CLASS_CNPG[@]}"}
echo "✓ CloudNativePG and its Barman Cloud plugin"

# No --wait: its CRDs read InProgress to Helm long after they're served (seen
# on the M5, 11 Oct), so wait on the deployment instead.
chart "$EXTERNAL_SECRETS_CHART_VERSION" "external-secrets-$EXTERNAL_SECRETS_CHART_VERSION.tgz"
release external-secrets external-secrets "${CHART[@]}" --server-side=false \
  --create-namespace --set installCRDs=true -f "$DIR/digests/external-secrets.yaml" \
  ${CLASS_EXTERNAL_SECRETS[@]+"${CLASS_EXTERNAL_SECRETS[@]}"}
applying && k -n external-secrets rollout status deployment/external-secrets-webhook --timeout=5m
echo "✓ External Secrets $EXTERNAL_SECRETS_CHART_VERSION"

# Server-side, as on the M5: a client-side apply over it would fight
# server-side apply's field ownership.
# Pinned whole before anything is applied, so a manifest its pin isn't for
# stops the install with nothing of it applied (AFK-14146).
SANDBOX=$(sandbox_class < "sandbox-with-extensions-$AGENT_SANDBOX_VERSION.yaml" | sandbox_digest)
manifest --server-side <<<"$SANDBOX"
# The label domains a SandboxClaim may put on its pod (AFK-962): a cell's
# agent labels a claimed warm pod with afk.dev-squad.com/session, which the
# controller's default list (sandbox.users.io alone) refuses as
# InvalidMetadata. The controller reads the list once at start, from this
# optional ConfigMap, so a change to it restarts the controller, and only a
# change: in hub-bundle's change set, the ConfigMap's entry is that restart
# (AFK-2836). The live value is compared as `$(…)` reads it, with its
# trailing newline gone, as the domains here have none.
SANDBOX_LABEL_DOMAINS=$'afk.dev-squad.com\nsandbox.users.io'
before=$(k -n agent-sandbox-system get configmap agent-sandbox-config -o jsonpath='{.data.allowed-label-domains}' 2>/dev/null || true)
manifest <<YAML
apiVersion: v1
kind: ConfigMap
metadata:
  name: agent-sandbox-config
  namespace: agent-sandbox-system
data:
  allowed-label-domains: |
$(printf '%s\n' "$SANDBOX_LABEL_DOMAINS" | sed 's/^/    /')
YAML
if applying && [ "$before" != "$SANDBOX_LABEL_DOMAINS" ]; then
  k -n agent-sandbox-system rollout restart deployment/agent-sandbox-controller
fi
applying && k -n agent-sandbox-system rollout status deployment/agent-sandbox-controller --timeout=5m
echo "✓ agent-sandbox $AGENT_SANDBOX_VERSION"

# Its CRDs (the Gateway API's, experimental channel, and Envoy Gateway's own)
# ship in the chart's crds/, which Helm installs once and never upgrades, and
# which a delivery's diff couldn't see. So they come from Envoy's
# gateway-crds-helm at the same version, applied server-side as a manifest,
# and the release skips its own (AFK-906).
chart "$ENVOY_GATEWAY_VERSION" "gateway-crds-helm-$ENVOY_GATEWAY_VERSION.tgz"
h template eg-crds "${CHART[@]}" \
  --set crds.gatewayAPI.enabled=true --set crds.envoyGateway.enabled=true \
  | manifest --server-side --force-conflicts
chart "$ENVOY_GATEWAY_VERSION" "gateway-helm-$ENVOY_GATEWAY_VERSION.tgz"
release envoy-gateway envoy-gateway-system "${CHART[@]}" --server-side=false \
  --create-namespace --skip-crds -f "$DIR/digests/gateway-helm.yaml" --wait ${CLASS_ENVOY[@]+"${CLASS_ENVOY[@]}"}
manifest < "$DIR/gateway-class.yaml"
applying && k wait --for=condition=Accepted gatewayclass/envoy --timeout=2m
echo "✓ Envoy Gateway $ENVOY_GATEWAY_VERSION, GatewayClass envoy"

echo "✓ vcluster: chart $VCLUSTER_CHART_VERSION pinned for environments"

# The deliverers' tokens (AFK-2443). Where hub.env says
# AFK_DELIVERERS_MINTED=true, as only where this hub's own board delivers to
# this cluster, the hub's server may mint each deliverer below an hour's
# token (deliverer-minter.yaml). Where it says AFK_DELIVERER_TOKENS=false,
# once every target here names its deliverer as minted:, no deliverer keeps
# a long-lived token Secret: each file's Secret is left out, and one still
# on the cluster is removed, its token with it.
case "${AFK_DELIVERER_TOKENS:-true}" in true|false) ;; *) echo "hub.env: AFK_DELIVERER_TOKENS is true or false, not $AFK_DELIVERER_TOKENS" >&2; exit 2 ;; esac
if [ "${AFK_DELIVERER_TOKENS:-true}" = false ] && [ "${AFK_DELIVERERS_MINTED:-}" != true ]; then
  echo "hub.env: AFK_DELIVERER_TOKENS=false leaves the deliverers no token at all without AFK_DELIVERERS_MINTED=true" >&2
  exit 2
fi
# deliverer FILE NAMESPACE ACCOUNT: one deliverer's file applied, with its
# token Secret or without it, and its minter's Role where the board mints.
deliverer() {
  local file=$1 ns=$2 sa=$3
  if [ "${AFK_DELIVERER_TOKENS:-true}" = true ]; then
    manifest < "$file"
  else
    python3 -I -c '
import re, sys
docs = re.split(r"(?m)^---[ \t]*$", sys.stdin.read())
kept = [d for d in docs if not re.search(r"(?m)^type: kubernetes\.io/service-account-token[ \t]*$", d)]
print("---".join(kept).strip("\n"))' < "$file" | manifest
    if [ -n "$(k -n "$ns" get secret "$sa-token" --ignore-not-found -o name)" ]; then
      remove "$ns" "Secret/$sa-token" "the board mints $sa's tokens, so its long-lived one goes"
    fi
  fi
  if [ "${AFK_DELIVERERS_MINTED:-}" = true ]; then
    sed -e "s/{{namespace}}/$ns/g" -e "s/{{account}}/$sa/g" "$DIR/deliverer-minter.yaml" | manifest
  fi
}

# Who the bundle's own delivery acts as from inside the cluster (AFK-1932).
deliverer "$DIR/deliverer.yaml" afk-deliver-bundle afk-deliver-bundle
echo "✓ the bundle's deliverer, afk-deliver-bundle"

# Who the fence delivery of each cell in this cluster acts as (AFK-3584),
# where the installation keeps cells here: a cluster-admin token nothing
# uses is only a liability.
if [ "${AFK_CELL_DELIVERER:-}" = true ]; then
  deliverer "$DIR/../cell/deliverer.yaml" afk-deliver-cell afk-deliver-cell
  echo "✓ the cells' deliverer, afk-deliver-cell"
fi

# Who a delivery of the hub's Terraform roots acts as (AFK-1938): reaching
# only the job namespaces the installation names, which are its own and may
# name its clients, so they are in hub.env rather than here.
# A state namespace (AFK_TERRAFORM_STATE_NAMESPACES, AFK-7826) holds a
# root's state and nothing else: hub.env names it for the deliverer's check
# alone, so it never gets a Role.
for ns in ${AFK_TERRAFORM_STATE_NAMESPACES:-}; do
  [[ "$ns" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || { echo "AFK_TERRAFORM_STATE_NAMESPACES: $ns isn't a namespace name" >&2; exit 2; }
  [[ " ${AFK_TERRAFORM_JOB_NAMESPACES:-} " != *" $ns "* ]] || { echo "AFK_TERRAFORM_STATE_NAMESPACES: $ns is a job namespace too, so the deliverer would get a Role in it" >&2; exit 2; }
done
deliverer "$DIR/terraform-deliverer.yaml" afk-deliver-terraform afk-deliver-terraform
for ns in ${AFK_TERRAFORM_JOB_NAMESPACES:-}; do
  [[ "$ns" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || { echo "AFK_TERRAFORM_JOB_NAMESPACES: $ns isn't a namespace name" >&2; exit 2; }
  sed "s/{{namespace}}/$ns/g" "$DIR/terraform-deliverer-role.yaml" | manifest
done
# A namespace hub.env no longer names keeps the Role and RoleBinding an
# earlier version gave it, which no apply takes away (AFK-6204): each is
# found by name, as one made before the label carries none, and removed.
# The namespace stays, with whatever else is in it.
# A failed read fails the run rather than reading as nothing to remove.
stale=$(k get roles.rbac.authorization.k8s.io,rolebindings.rbac.authorization.k8s.io -A \
  --field-selector metadata.name=afk-deliver-terraform \
  -o jsonpath='{range .items[*]}{.kind}/{.metadata.name} {.metadata.namespace}{"\n"}{end}')
swept=()
while read -r what ns; do
  [ -n "$what" ] || continue
  [[ " ${AFK_TERRAFORM_JOB_NAMESPACES:-} " == *" $ns "* ]] && continue
  remove "$ns" "$what" "hub.env no longer names $ns"
  [[ " ${swept[*]-} " == *" $ns "* ]] || swept+=("$ns")
done <<< "$stale"
echo "✓ the terraform deliverer, afk-deliver-terraform${AFK_TERRAFORM_JOB_NAMESPACES:+, in ${AFK_TERRAFORM_JOB_NAMESPACES}}"

# Each throwaway sandbox's fence (AFK-3162): its runner's namespace, which is
# also a job namespace above, reaches only its proxy and its mirror
# (sandbox-egress.yaml). The hosts, the fixed IPs and the namespace are the
# installation's, in hub.env; the providers are afk's list at this commit.
# The mirror's ConfigMap is applied between the documents before its
# Deployment and the Deployment itself, each its own apply, so a pod the
# Deployment's change rolls mounts the list it rolled for, and a refused list
# stops the run before the Deployment changes (AFK-14198).
PROVIDERS="$DIR/../terraform/throwaway/providers.json"
short_hash() { shasum -a 256 | cut -c1-12; }
# mirror_part 1|2: the rendered sandbox-egress.yaml on stdin, before the
# sandbox-mirror Deployment (1) or from it on (2), failing where it has none.
mirror_part() {
  awk -v part="$1" '
    function flush() {
      if (doc ~ /\nkind: Deployment\n/ && doc ~ /\n  name: sandbox-mirror\n/) found = 1
      if ((part == 1) == !found) printf "%s", doc
      doc = ""
    }
    /^---$/ { flush() }
    { doc = doc $0 "\n" }
    END { flush(); if (!found) { print "sandbox-egress.yaml has no Deployment sandbox-mirror" > "/dev/stderr"; exit 1 } }'
}
for ns in ${AFK_THROWAWAY_NAMESPACES:-}; do
  [[ "$ns" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || { echo "AFK_THROWAWAY_NAMESPACES: $ns isn't a namespace name" >&2; exit 2; }
  [[ " ${AFK_TERRAFORM_JOB_NAMESPACES:-} " == *" $ns "* ]] || { echo "AFK_THROWAWAY_NAMESPACES: $ns isn't in AFK_TERRAFORM_JOB_NAMESPACES, so afk's executor couldn't run there" >&2; exit 2; }
  : "${AFK_SANDBOX_PROXY_IP:?hub.env names no AFK_SANDBOX_PROXY_IP}" "${AFK_SANDBOX_MIRROR_IP:?hub.env names no AFK_SANDBOX_MIRROR_IP}"
  : "${AFK_SANDBOX_EGRESS_HOSTS:?hub.env names no AFK_SANDBOX_EGRESS_HOSTS}"
  domains=""
  for h in $AFK_SANDBOX_EGRESS_HOSTS; do
    [[ "$h" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]] || { echo "AFK_SANDBOX_EGRESS_HOSTS: $h isn't a host name" >&2; exit 2; }
    domains="${domains:+$domains, }\"$h:443\""
  done
  mirror_list=$(k create configmap sandbox-mirror -n "$ns-egress" --from-file=providers.json="$PROVIDERS" --dry-run=client -o yaml)
  # {{providers_hash}} is the hash of the ConfigMap as kubectl renders it, so
  # a kubectl that renders it differently rolls the mirror once.
  egress=$(sed -e "s/{{namespace}}/$ns/g" -e "s/{{proxy_ip}}/$AFK_SANDBOX_PROXY_IP/g" -e "s/{{mirror_ip}}/$AFK_SANDBOX_MIRROR_IP/g" \
    -e "s/{{domains}}/[$domains]/g" -e "s/{{proxy_config_hash}}/$(printf '%s' "$domains" | short_hash)/g" \
    -e "s/{{providers_hash}}/$(printf '%s\n' "$mirror_list" | short_hash)/g" "$DIR/sandbox-egress.yaml")
  before=$(mirror_part 1 <<< "$egress")
  mirror=$(mirror_part 2 <<< "$egress")
  manifest <<< "$before"
  manifest <<< "$mirror_list"
  manifest <<< "$mirror"
  if applying; then
    k -n "$ns-egress" rollout status deployment/sandbox-proxy --timeout=5m
    k -n "$ns-egress" rollout status deployment/sandbox-mirror --timeout=5m
  fi
done
[ -z "${AFK_THROWAWAY_NAMESPACES:-}" ] || echo "✓ the throwaway sandboxes' fences, in ${AFK_THROWAWAY_NAMESPACES}"

# What the hub's afk-pg disk reader may read of the kubelet (AFK-2740).
manifest < "$DIR/pg-disk-reader.yaml"
echo "✓ afk-pg's disk reader may get nodes/stats"

# What the hub's deliverer may read of the volumes a release's claims bind (AFK-7984).
manifest < "$DIR/hub-deliverer-volumes.yaml"
echo "✓ the hub's deliverer may get persistentvolumes"

# A staging cluster's read-only identity (AFK-7223), where hub.env says
# AFK_STAGING_READER=true: afk-stg-reader, and the minter afk's server mints
# its two-hour tokens with (staging-reader.yaml). Never on production's.
if [ "${AFK_STAGING_READER:-}" = true ]; then
  manifest < "$DIR/staging-reader.yaml"
  echo "✓ the staging reader, afk-stg-reader, and its minter"
  # The soak's restarter (AFK-5517): its Role is in the hub's namespace, which
  # the hub's own install makes, so a fresh cluster gets it at the next delivery.
  if applying && ! k get namespace afk >/dev/null 2>&1; then
    echo "· no namespace afk yet, so the soak's restarter waits for the next delivery after the hub's install"
  else
    manifest < "$DIR/staging-restarter.yaml"
    echo "✓ the soak's restarter, afk-stg-restarter, which may restart afk-hub alone"
  fi
fi

# afk-pg's backup taker (AFK-12382), where hub.env says
# AFK_PG_BACKUP_TAKER=true: the identity afk's take-base-backup tool runs as,
# whose tokens only the hub's server mints, so never without
# AFK_DELIVERERS_MINTED=true. Its Role is in the hub's namespace, as the
# soak's restarter's is.
case "${AFK_PG_BACKUP_TAKER:-}" in ""|true|false) ;; *) echo "hub.env: AFK_PG_BACKUP_TAKER is true or false, not $AFK_PG_BACKUP_TAKER" >&2; exit 2 ;; esac
if [ "${AFK_PG_BACKUP_TAKER:-}" = true ]; then
  if [ "${AFK_DELIVERERS_MINTED:-}" != true ]; then
    echo "hub.env: AFK_PG_BACKUP_TAKER=true needs AFK_DELIVERERS_MINTED=true, since the taker has no token but the hour's ones the hub's server mints" >&2
    exit 2
  fi
  if applying && ! k get namespace afk >/dev/null 2>&1; then
    echo "· no namespace afk yet, so afk-pg's backup taker waits for the next delivery after the hub's install"
  else
    manifest < "$DIR/pg-backup-taker.yaml"
    sed -e "s/{{namespace}}/afk-pg-backup-taker/g" -e "s/{{account}}/afk-pg-backup-taker/g" "$DIR/deliverer-minter.yaml" | manifest
    echo "✓ afk-pg's backup taker, afk-pg-backup-taker, which may make afk-pg-taken-<hour> alone"
  fi
fi

# afk-pg's replica restarter and slot keeper (AFK-14112), where hub.env says
# AFK_PG_REPLICA_TOOLS=true: the identities afk's restart-pg-replica and
# remake-pg-slot tools run as, whose tokens only the hub's server mints, so
# never without AFK_DELIVERERS_MINTED=true. Their Roles are in the hub's
# namespace, as the backup taker's is.
case "${AFK_PG_REPLICA_TOOLS:-}" in ""|true|false) ;; *) echo "hub.env: AFK_PG_REPLICA_TOOLS is true or false, not $AFK_PG_REPLICA_TOOLS" >&2; exit 2 ;; esac
if [ "${AFK_PG_REPLICA_TOOLS:-}" = true ]; then
  if [ "${AFK_DELIVERERS_MINTED:-}" != true ]; then
    echo "hub.env: AFK_PG_REPLICA_TOOLS=true needs AFK_DELIVERERS_MINTED=true, since the tools' identities have no token but the hour's ones the hub's server mints" >&2
    exit 2
  fi
  if applying && ! k get namespace afk >/dev/null 2>&1; then
    echo "· no namespace afk yet, so afk-pg's replica tools wait for the next delivery after the hub's install"
  else
    manifest < "$DIR/pg-replica-tools.yaml"
    for who in afk-pg-restarter afk-pg-slot-keeper; do
      sed -e "s/{{namespace}}/$who/g" -e "s/{{account}}/$who/g" "$DIR/deliverer-minter.yaml" | manifest
    done
    echo "✓ afk-pg's replica restarter and slot keeper, afk-pg-restarter and afk-pg-slot-keeper"
  fi
fi

# The node upgrader (AFK-13696), where hub.env says AFK_NODE_UPGRADER=true:
# the identity a delivery to a one-node installation's node target writes
# k3s's upgrade Plans as, whose tokens only the hub's server mints, so never
# without AFK_DELIVERERS_MINTED=true. Its policy admits the upgrade image on
# the hub's Zot alone, by the host hub.env names as AFK_HUB_ZOT_HOST. Its
# Role is in the controller's namespace, which the node's bring-up makes.
case "${AFK_NODE_UPGRADER:-}" in ""|true|false) ;; *) echo "hub.env: AFK_NODE_UPGRADER is true or false, not $AFK_NODE_UPGRADER" >&2; exit 2 ;; esac
if [ "${AFK_NODE_UPGRADER:-}" = true ]; then
  if [ "${AFK_DELIVERERS_MINTED:-}" != true ]; then
    echo "hub.env: AFK_NODE_UPGRADER=true needs AFK_DELIVERERS_MINTED=true, since the upgrader has no token but the hour's ones the hub's server mints" >&2
    exit 2
  fi
  if ! [[ "${AFK_HUB_ZOT_HOST:-}" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?$ ]]; then
    echo "hub.env: AFK_NODE_UPGRADER=true needs AFK_HUB_ZOT_HOST, the hub's Zot as a registry host, not '${AFK_HUB_ZOT_HOST:-}'" >&2
    exit 2
  fi
  if applying && ! k get namespace system-upgrade >/dev/null 2>&1; then
    echo "· no namespace system-upgrade yet, so the node upgrader waits for the next delivery after the node's bring-up"
  else
    sed -e "s/{{zot}}/$AFK_HUB_ZOT_HOST/g" "$DIR/node-upgrader.yaml" | manifest
    sed -e "s/{{namespace}}/afk-node-upgrader/g" -e "s/{{account}}/afk-node-upgrader/g" "$DIR/deliverer-minter.yaml" | manifest
    echo "✓ the node upgrader, afk-node-upgrader, which may write afk-node-upgrade and afk-node-reboot alone"
  fi
fi

# The class afk-home's snapshots are taken in (AFK-4954), on AKS, whose
# snapshot controller and its CRDs are AKS's own: a cluster without them
# (deploy/local's) gets none.
if [ "$CLOUD" = azure ] && k get crd volumesnapshotclasses.snapshot.storage.k8s.io >/dev/null 2>&1; then
  manifest < "$DIR/home-snapshot-class.yaml"
  echo "✓ VolumeSnapshotClass afk-home-snapshots"
fi

# The check mode above (AFK-10839), said after the last block whatever
# hub.env names: verify's diff runs after the sweep, without the judged
# delivery's removals, so only check mode knows what to read.
declare_check
