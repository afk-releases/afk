#!/usr/bin/env bash
#
# An AFK's hub (AFK-810), installed or upgraded idempotently from a landed
# commit: OpenBao as release `openbao` (namespace openbao), its nightly
# snapshot, and the afk-hub chart as release `afk-hub` (namespace afk).
#
#   deploy/hub/install.sh <hub directory>   # reads its hub.env and values file
#
# The directory is an installation's (AFK-1049): an AFK's own repo holds its
# hub's hub.env and values, and runs this script from afk at the commit it
# pins. examples/azure/hub is the shape.
#
# Once installed, the hub changes only by delivery (AFK-906): afk's hub
# target runs this script at the delivered commit, first with
# AFK_DELIVERY_MODE=diff for the change set, then to apply it. Run directly
# against a cluster that already has it, it refuses (../delivery.sh).
#
# The images are the values file's digests: afk's release, published by this
# script from the cell that built it (publish-release.py, AFK-638), or pushed
# by image.sh where a hub has no release train yet. OpenBao is
# initialised once afterwards, by the user (openbao/init.py). It calls no
# `az`: what it once looked up (the tenant, OpenBao's identity) is in hub.env
# by id (AFK-1932), so a delivery can run it inside the hub's own cluster
# as the target's deliverer (chart/templates/deliverer.yaml). Run by hand,
# reaching the cluster takes the user's `az login` and kubelogin (see "Dev
# Squad's AFK").
# Nothing here reads or prints a Secret, but for the internal CA's public
# certificate, which it publishes.
#
# On EKS (AFK-2143), hub.env says AFK_CLOUD=aws and names, by value, what the
# installation's AWS roots made: the seal's KMS key (AFK_OPENBAO_KMS_KEY_ID)
# and its Region (AFK_AWS_REGION), the snapshots' bucket (AFK_SNAPSHOT_BUCKET)
# and, where it isn't gp3-cmk, OpenBao's storage class (AFK_STORAGE_CLASS).
# OpenBao then installs from openbao/values-aws.yaml, and its snapshots go to
# S3 (openbao/snapshot-aws.yaml). OpenBao's IAM role is named nowhere here:
# the hub root's Pod Identity association gives it to openbao/openbao
# (AFK-2146).
# Unset, it is Azure.
#
# Off Azure (deploy/local, AFK-1427), a hub.env naming AFK_OPENBAO_VALUES
# gives OpenBao's values itself, a file in the hub directory with its own
# seal, installed as they are: no `az` is called, and no nightly snapshot
# is made, since there's no storage account to send it to. Unset, as on
# Azure, everything below is as it was.
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory>, an installation hub/ holding hub.env and its values}" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$INST/hub.env"
CTX="$AFK_KUBE_CONTEXT"
CLOUD="${AFK_CLOUD:-azure}"
case "$CLOUD" in azure|aws) ;; *) echo "hub.env: AFK_CLOUD is azure or aws, not $CLOUD" >&2; exit 2 ;; esac
OPENBAO_CHART_VERSION=0.30.8   # OpenBao v2.7.3
k() { kubectl --context "$CTX" "$@"; }
h() { helm --kube-context "$CTX" "$@"; }
# shellcheck source=../delivery.sh
. "$DIR/../delivery.sh"
# shellcheck source=cnpg-webhook.sh
. "$DIR/cnpg-webhook.sh"
# shellcheck source=internal-ca.sh
. "$DIR/internal-ca.sh"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
# kubeContext: the one context the server mints deliverers' tokens on (AFK-2443).
VALUES=(-f "$INST/$AFK_HUB_VALUES" --set-string "kubeContext=$CTX")
# A staging hub (AFK-6584): its values name driver.host, and the hub that
# delivers it hands its public key as AFK_HUB_ENVIRONMENT_KEY
# (src/lib/delivery/helm.ts), with which it reads that hub's journey
# replays' driver tokens. A hub whose values name no driver.host renders
# nothing of it, the key or not.
if [ -n "${AFK_HUB_ENVIRONMENT_KEY:-}" ]; then
  VALUES+=(--set "driver.key=$AFK_HUB_ENVIRONMENT_KEY")
fi
# The account's pull-through cache (AFK-2149), where hub.env names
# AFK_IMAGE_MIRROR: afk-pg's Cluster names its image as cluster-base's
# afk-image-mirror rewrites its pods', or CloudNativePG remakes them without end.
if [ -n "${AFK_IMAGE_MIRROR:-}" ]; then
  [[ "$AFK_IMAGE_MIRROR" =~ ^[a-z0-9.-]+(:[0-9]+)?$ ]] || { echo "hub.env: AFK_IMAGE_MIRROR is a registry host, not $AFK_IMAGE_MIRROR" >&2; exit 2; }
  VALUES+=(--set-string "imageMirror=$AFK_IMAGE_MIRROR")
fi

# A hub rebuilt against a bucket that outlives it (the AWS rehearsal,
# AFK-2148) needs a new afk-pg archive folder at each rebuild, since
# barman-cloud won't archive into one that holds an archive. Where hub.env
# names AFK_BACKUP_SERVER_PREFIX, backup.serverName is that prefix and the
# VPC id, which is new at each rebuild and fixed for a lasting hub.
if [ -n "${AFK_BACKUP_SERVER_PREFIX:-}" ]; then
  [ "$CLOUD" = aws ] || { echo "hub.env: AFK_BACKUP_SERVER_PREFIX is for a hub on AWS (AFK-2148)" >&2; exit 2; }
  VALUES+=(--set "backup.serverName=$AFK_BACKUP_SERVER_PREFIX-${AFK_VPC_ID:?hub.env names AFK_BACKUP_SERVER_PREFIX and no AFK_VPC_ID}")
fi

# The cutover's gap (AFK-815): with AFK_SWITCH=1 the user runs the switch's
# promote, first boot and final boot by hand, since no board is up to
# deliver them. The promote's FINAL LSN exists only after the M5 has stopped,
# when nothing can land, so it comes as AFK_FINAL_LSN, laid over the values
# as postgres.recovery.finalLsn for promote-guard.sh to check.
if [ -n "${AFK_FINAL_LSN:-}" ]; then
  [ -n "${AFK_SWITCH:-}" ] || { echo "AFK_FINAL_LSN is the cutover's alone: set AFK_SWITCH=1 with it (AFK-815)" >&2; exit 2; }
  [[ "$AFK_FINAL_LSN" =~ ^[0-9A-Fa-f]{1,8}/[0-9A-Fa-f]{1,8}$ ]] \
    || { echo "AFK_FINAL_LSN is '$AFK_FINAL_LSN', not the FINAL LSN the M5's switch command printed" >&2; exit 2; }
  printf 'postgres:\n  recovery:\n    finalLsn: "%s"\n' "$AFK_FINAL_LSN" > "$TMP/switch.yaml"
  VALUES+=(-f "$TMP/switch.yaml")
fi
# Where afk-home's disk attaches (AFK-13060): the required node affinity of
# the volume the claim is bound to, laid over the values as
# server.sharedHome.homeNodeAffinity, so the anchor that two servers on one
# disk follow (chart/templates/home-anchor.yaml) lands only where the disk can
# go with them. Read in diff and apply alike, so the change set renders what
# the upgrade does: the deliverer may get persistentvolumes
# (cluster-base/hub-deliverer-volumes.yaml, AFK-7984). A claim not yet bound,
# or not made, sets nothing.
HOME_VOLUME=$(k -n afk get pvc afk-home -o jsonpath='{.spec.volumeName}' 2>/dev/null || true)
if [ -n "$HOME_VOLUME" ]; then
  k get pv "$HOME_VOLUME" -o json | python3 -I -c '
import json, sys
spec = json.load(sys.stdin).get("spec") or {}
terms = ((spec.get("nodeAffinity") or {}).get("required") or {}).get("nodeSelectorTerms") or []
print(json.dumps({"server": {"sharedHome": {"homeNodeAffinity": terms}}}))' > "$TMP/home-volume.json"
  VALUES+=(-f "$TMP/home-volume.json")
fi
switch_gap() {
  h template afk-hub "$DIR/chart" --namespace afk "${VALUES[@]}" --show-only templates/postgres.yaml \
    | bash "$DIR/switch-gap.sh" "$CTX" "$INST" "$DIR/../.."
}
refuse_direct afk

# A promote of afk-pg's replica of the M5 (AFK-3355) can't be undone, so it
# is refused before anything changes, at the change set too, until the
# replica holds the M5's moved mark at its FINAL LSN (promote-guard.sh).
h template afk-hub "$DIR/chart" --namespace afk "${VALUES[@]}" --show-only templates/postgres.yaml \
  | bash "$DIR/promote-guard.sh" "$CTX"

# OpenBao's chart, fetched before anything is applied and on every path,
# the take-down's included, by ../copy/sources.sh's fetch_source: from
# AFK_CHARTS_DIR where it names a directory, so a full or kind copy's install
# fetches nothing, otherwise from the URL ../copy/sources.json names, refused
# unless it hashes to the sha256 the list names (AFK-14803). The rest runs in
# the directory it was fetched into, so each release names the file by its
# name alone, the same on every run, with the version its release line names.
# shellcheck source=../copy/sources.sh
. "$DIR/../copy/sources.sh"
fetch_source "$TMP" "openbao-$OPENBAO_CHART_VERSION.tgz" "$DIR/../copy/sources.json"
OPENBAO_CHART=("openbao-$OPENBAO_CHART_VERSION.tgz" --version "$OPENBAO_CHART_VERSION")
cd "$TMP"

# The take-down (AFK-2146), on AWS alone: hub.env's AFK_HUB_DOWN, 1 then 2,
# each landed and delivered in turn. At 1 the afk-hub release drops all but
# the claims it keeps, which it renders without keep, so its door's Gateway
# goes, and with it the NLB the load balancer controller made, and afk-pg's
# Cluster, with its claims; OpenBao's StatefulSet is told to delete its
# claim with it. At 2 both releases render nothing, so the rest of the claims
# go, and their volumes with them. The apply ends once they are gone. No
# release is copied in, and nothing else is applied: declare_down tells afk's
# delivery so, and that the door is meant to stop answering (AFK-5452).
if [ -n "${AFK_HUB_DOWN:-}" ]; then
  case "$AFK_HUB_DOWN" in 1|2) ;; *) echo "hub.env: AFK_HUB_DOWN is 1 or 2, not $AFK_HUB_DOWN" >&2; exit 2 ;; esac
  [ "$CLOUD" = aws ] || { echo "hub.env: AFK_HUB_DOWN is for a hub on AWS (AFK-2146)" >&2; exit 2; }
  sed -e "s|__KMS_KEY__|${AFK_OPENBAO_KMS_KEY_ID:?hub.env names no AFK_OPENBAO_KMS_KEY_ID}|g" \
    -e "s|__REGION__|${AFK_AWS_REGION:?hub.env names no AFK_AWS_REGION}|g" \
    -e "s|__STORAGE_CLASS__|${AFK_STORAGE_CLASS:-gp3-cmk}|g" \
    "$DIR/openbao/values-aws.yaml" > "$TMP/openbao-values.yaml"
  if [ "$AFK_HUB_DOWN" = 1 ]; then
    OPENBAO_DOWN=(--set server.persistentVolumeClaimRetentionPolicy.whenDeleted=Delete --set server.persistentVolumeClaimRetentionPolicy.whenScaled=Retain)
  else
    OPENBAO_DOWN=(--set server.enabled=false --set injector.enabled=false)
  fi
  echo "the hub's take-down, step $AFK_HUB_DOWN"
  release openbao openbao "${OPENBAO_CHART[@]}" \
    -f "$TMP/openbao-values.yaml" "${OPENBAO_DOWN[@]}"
  release afk-hub afk "$DIR/chart" "${VALUES[@]}" --set "down=$AFK_HUB_DOWN"
  declare_down
  applying || exit 0
  gone() { [ -z "$(k "$@" -o name)" ]; }
  if [ "$AFK_HUB_DOWN" = 1 ]; then
    DOOR=(-n envoy-gateway-system get svc -l gateway.envoyproxy.io/owning-gateway-name=afk-hub,gateway.envoyproxy.io/owning-gateway-namespace=afk)
    for _ in $(seq 1 90); do gone "${DOOR[@]}" && break; sleep 10; done
    gone "${DOOR[@]}" || { echo "the door's Service, and so its NLB, is still there" >&2; exit 1; }
    gone -n afk get pvc -l cnpg.io/cluster=afk-pg || k -n afk wait --for=delete pvc -l cnpg.io/cluster=afk-pg --timeout=600s
  else
    for ns in afk openbao; do gone -n "$ns" get pvc || k -n "$ns" wait --for=delete pvc --all --timeout=600s; done
    claimed() { k get pv -o jsonpath='{range .items[?(@.spec.claimRef.namespace=="afk")]}{.metadata.name}{"\n"}{end}{range .items[?(@.spec.claimRef.namespace=="openbao")]}{.metadata.name}{"\n"}{end}'; }
    for _ in $(seq 1 60); do [ -z "$(claimed)" ] && break; sleep 10; done
    [ -z "$(claimed)" ] || { echo "a volume of afk's or openbao's claims is still there" >&2; exit 1; }
  fi
  echo "✓ the hub's take-down, step $AFK_HUB_DOWN"
  exit 0
fi

# OpenBao's values, gathered before anything changes (AFK-9854), so that the
# size its release renders for its raft disk is read, and a size the claim
# can't take refused, first, from the chart fetched above.
# OpenBao beside the hub's own parts (AFK-6631): in afk-platform, so a cell's
# parts never outrank it on a node they share. Its memory request is its
# limit already. An installation's own values (AFK_OPENBAO_VALUES) name its
# class themselves.
OPENBAO_CLASS=(--set server.priorityClassName=afk-platform)
# Its memory, request and limit alike, where hub.env names AFK_OPENBAO_MEMORY
# (AFK-8994); unnamed, openbao/values.yaml's, which says where it comes from.
if [ -n "${AFK_OPENBAO_MEMORY:-}" ]; then
  OPENBAO_CLASS+=(--set-string "server.resources.requests.memory=$AFK_OPENBAO_MEMORY" --set-string "server.resources.limits.memory=$AFK_OPENBAO_MEMORY")
fi
if [ -n "${AFK_OPENBAO_VALUES:-}" ]; then
  OPENBAO_VALUES=(-f "$INST/$AFK_OPENBAO_VALUES")
elif [ "$CLOUD" = aws ]; then
  # The key and the bucket by value, from hub.env (AFK-2143), as Azure's ids
  # are: a delivery run in the hub's own cluster reads no state. The role is
  # EKS Pod Identity's, by its association with openbao/openbao (AFK-2146).
  sed -e "s|__KMS_KEY__|${AFK_OPENBAO_KMS_KEY_ID:?hub.env names no AFK_OPENBAO_KMS_KEY_ID}|g" \
    -e "s|__REGION__|${AFK_AWS_REGION:?hub.env names no AFK_AWS_REGION}|g" \
    -e "s|__STORAGE_CLASS__|${AFK_STORAGE_CLASS:-gp3-cmk}|g" \
    "$DIR/openbao/values-aws.yaml" > "$TMP/openbao-values.yaml"
  OPENBAO_VALUES=(-f "$TMP/openbao-values.yaml" ${OPENBAO_CLASS[@]+"${OPENBAO_CLASS[@]}"})
else
  # The tenant and OpenBao's identity by id, from hub.env (AFK-1932): a delivery
  # run in the hub's own cluster has no `az login` to look them up with.
  sed -e "s/__TENANT__/${AFK_TENANT_ID:?hub.env names no AFK_TENANT_ID}/g" -e "s/__VAULT__/$AFK_KEY_VAULT/g" \
    -e "s/__CLIENT_ID__/${AFK_OPENBAO_CLIENT_ID:?hub.env names no AFK_OPENBAO_CLIENT_ID}/g" \
    "$DIR/openbao/values.yaml" > "$TMP/openbao-values.yaml"
  OPENBAO_VALUES=(-f "$TMP/openbao-values.yaml" ${OPENBAO_CLASS[@]+"${OPENBAO_CLASS[@]}"})
fi
# Its raft disk's size is the installation's: hub.env's AFK_OPENBAO_STORAGE
# where it names one, and unset, each values file's own. The release's
# render is read rather than the value, so every path takes the same grow.
if [ -n "${AFK_OPENBAO_STORAGE:-}" ]; then OPENBAO_VALUES+=(--set "server.dataStorage.size=$AFK_OPENBAO_STORAGE"); fi
OPENBAO_SIZE=$(h template openbao "${OPENBAO_CHART[@]}" --namespace openbao "${OPENBAO_VALUES[@]}" --show-only templates/server-statefulset.yaml 2>/dev/null \
  | awk '/^kind: StatefulSet$/ { s = 1 } s && /^  volumeClaimTemplates:/ { v = 1 } v && /^ +name: data$/ { d = 1 }
         d && !done && /^ +storage: / { print $2; done = 1 }' || true)
OPENBAO_TEMPLATE=$(k -n openbao get statefulset openbao \
  -o jsonpath='{.spec.volumeClaimTemplates[?(@.metadata.name=="data")].spec.resources.requests.storage}' 2>/dev/null || true)
# afk-pg's sizes as the chart renders them: data, WAL and instances.
PG_SIZES=$(h template afk-hub "$DIR/chart" --namespace afk "${VALUES[@]}" --show-only templates/postgres.yaml 2>/dev/null \
  | awk '/^kind: Cluster$/ { c = 1; next } /^---/ { c = 0 } c && /^  instances: / { n = $2 }
         c && /^  (storage|walStorage):$/ { r = $1 } c && r && /^    size: / { s[r] = $2; r = "" }
         END { if (s["storage:"]) print s["storage:"], (s["walStorage:"] ? s["walStorage:"] : "-"), (n ? n : 1) }' || true)
# The live claim template at another size than the render's, read as
# quantities, so a size written another way (2048Mi) matches the API
# server's own (2Gi) (AFK-9944).
OPENBAO_REMAKE=
if [ -n "$OPENBAO_SIZE" ]; then
  python3 -I "$DIR/openbao_grow.py" check "$CTX" "$OPENBAO_SIZE"
  OPENBAO_REMAKE=$(python3 -I "$DIR/openbao_grow.py" remade "$CTX" "$OPENBAO_SIZE" "$OPENBAO_TEMPLATE")
  # Each grow's worst case fits the delivery Job's hour with the install's
  # other steps, and both together don't (openbao_grow.worst, pg_grow.worst):
  # a run that would grow both is refused, so each lands and delivers alone.
  # shellcheck disable=SC2086 # three words: data, WAL and instances
  if [ -n "$(python3 -I "$DIR/openbao_grow.py" pending "$CTX" "$OPENBAO_SIZE")" ] && [ -n "$PG_SIZES" ] \
    && [ -n "$(python3 -I "$DIR/pg_grow.py" diff "$CTX" afk afk-pg $PG_SIZES)" ]; then
    echo "This run would grow OpenBao's raft disk and afk-pg's disks together, which may not fit the delivery's hour, so nothing was changed: grow one, deliver it, then the other" >&2
    exit 1
  fi
fi

# The hub's internal CA (AFK-1063, internal-ca.yaml), and OpenBao's
# certificate from it, before OpenBao starts on it. Its certificate alone is
# published, as the ConfigMap afk-internal-ca in each namespace whose clients
# verify against it: openbao (the snapshot job, the door's policy) and afk
# (afk's server, to Postgres and OpenBao). Its key stays cert-manager's.
for ns in openbao afk; do k create namespace "$ns" --dry-run=client -o yaml | manifest >/dev/null; done
manifest < "$DIR/internal-ca.yaml" >/dev/null
if applying; then
  k -n cert-manager wait --for=condition=Ready certificate/afk-internal-ca --timeout=300s
  k -n openbao wait --for=condition=Ready certificate/openbao-tls --timeout=300s
fi
publish_internal_ca

# OpenBao (AFK-9854): its raft disk brought to the size the release renders
# first, detached where it won't grow attached (openbao_grow.py). Helm takes
# a new claim template only on a StatefulSet made again, since the API server
# won't change one in place, so applying, the StatefulSet is deleted around
# its running pod just before the release makes it again, with nothing
# between the two. In diff mode the release renders the live template, which
# kubectl diff can read, and the grow, what the confirm may restart, and a
# grow an earlier run left short are lines after its block.
OPENBAO_LIVE=()
if [ -n "$OPENBAO_SIZE" ]; then
  if applying; then
    python3 -I "$DIR/openbao_grow.py" apply "$CTX" "$OPENBAO_SIZE"
  elif [ -n "$OPENBAO_REMAKE" ]; then
    OPENBAO_LIVE=(--set "server.dataStorage.size=$OPENBAO_TEMPLATE")
  fi
fi
if applying && [ -n "$OPENBAO_REMAKE" ]; then
  k -n openbao delete statefulset openbao --cascade=orphan
fi
release openbao openbao "${OPENBAO_CHART[@]}" \
  --create-namespace "${OPENBAO_VALUES[@]}" ${OPENBAO_LIVE[@]+"${OPENBAO_LIVE[@]}"}
if [ -n "$OPENBAO_SIZE" ] && ! applying; then python3 -I "$DIR/openbao_grow.py" diff "$CTX" "$OPENBAO_SIZE" "$OPENBAO_TEMPLATE" >&3; fi
if [ -n "${AFK_OPENBAO_VALUES:-}" ]; then
  echo "✓ OpenBao (chart $OPENBAO_CHART_VERSION), with the installation's own values ($AFK_OPENBAO_VALUES), no snapshots"
elif [ "$CLOUD" = aws ]; then
  k -n openbao create configmap openbao-snapshot --from-file="$DIR/openbao/snapshot.py" \
    --dry-run=client -o yaml | manifest >/dev/null
  sed -e "s|__BUCKET__|${AFK_SNAPSHOT_BUCKET:?hub.env names no AFK_SNAPSHOT_BUCKET}|" -e "s|__REGION__|$AFK_AWS_REGION|" \
    -e "s|__PREFIX__|$AFK_SNAPSHOT_PREFIX|" "$DIR/openbao/snapshot-aws.yaml" | manifest >/dev/null
  echo "✓ OpenBao (chart $OPENBAO_CHART_VERSION), sealed by $AFK_OPENBAO_KMS_KEY_ID, snapshots to s3://$AFK_SNAPSHOT_BUCKET/$AFK_SNAPSHOT_PREFIX"
else
  k -n openbao create configmap openbao-snapshot --from-file="$DIR/openbao/snapshot.py" \
    --dry-run=client -o yaml | manifest >/dev/null
  sed -e "s|__ACCOUNT__|$AFK_SNAPSHOT_ACCOUNT|" -e "s|__CONTAINER__|$AFK_SNAPSHOT_CONTAINER|" -e "s|__PREFIX__|$AFK_SNAPSHOT_PREFIX|" \
    "$DIR/openbao/snapshot.yaml" | manifest >/dev/null
  # Its weekly restore check (AFK-5749), in a throwaway of openbao-0's own
  # image, memory limit and raft room, read from the release's render, so an
  # installation that grows openbao-0 (AFK_OPENBAO_MEMORY, AFK_OPENBAO_STORAGE)
  # grows the throwaway that restores its whole store.
  OPENBAO_SERVER=$(h template openbao "${OPENBAO_CHART[@]}" --namespace openbao "${OPENBAO_VALUES[@]}" --show-only templates/server-statefulset.yaml)
  OPENBAO_IMAGE=$(awk '!done && /^ +image: / { gsub(/"/, "", $2); print $2; done = 1 }' <<<"$OPENBAO_SERVER")
  OPENBAO_MEMORY=$(awk '/^ +limits:/ { l = 1; next } l && !done && /^ +memory: / { gsub(/"/, "", $2); print $2; done = 1 }' <<<"$OPENBAO_SERVER")
  [ -n "$OPENBAO_IMAGE" ] || { echo "✗ the openbao release renders no image for openbao-0" >&2; exit 1; }
  [ -n "$OPENBAO_MEMORY" ] || { echo "✗ the openbao release renders no memory limit for openbao-0" >&2; exit 1; }
  [ -n "$OPENBAO_SIZE" ] || { echo "✗ the openbao release renders no data claim for openbao-0" >&2; exit 1; }
  k -n openbao create configmap openbao-restore-check --from-file="$DIR/openbao/restore_check_job.py" \
    --dry-run=client -o yaml | manifest >/dev/null
  sed -e "s|__IMAGE__|$OPENBAO_IMAGE|" -e "s|__MEMORY__|$OPENBAO_MEMORY|g" -e "s|__DATA_SIZE__|$OPENBAO_SIZE|" \
    -e "s|__ACCOUNT__|$AFK_SNAPSHOT_ACCOUNT|" -e "s|__CONTAINER__|$AFK_SNAPSHOT_CONTAINER|" \
    -e "s|__PREFIX__|$AFK_SNAPSHOT_PREFIX|" -e "s|__VAULT_HOST__|$AFK_KEY_VAULT.vault.azure.net|" \
    -e "s|__BLOB_HOST__|$AFK_SNAPSHOT_ACCOUNT.blob.core.windows.net|" \
    "$DIR/openbao/restore-check.yaml" | manifest >/dev/null
  echo "✓ OpenBao (chart $OPENBAO_CHART_VERSION), sealed by $AFK_KEY_VAULT, snapshots to $AFK_SNAPSHOT_ACCOUNT/$AFK_SNAPSHOT_CONTAINER/$AFK_SNAPSHOT_PREFIX, restored weekly into a throwaway"
fi

# afk's release (AFK-638): the digests the installation's hub/release.json
# names, copied from the cell that built them into this hub's Zot before
# anything pulls them. In diff mode, each one the hub's Zot doesn't hold yet
# is a line of the change set. The copy comes before the chart grows Zot's
# disk, so the size the chart renders for zot-data goes with it: applying,
# it grows the claim to that first, and a copy that won't fit is refused in
# either mode (AFK-1817).
if [ -f "$INST/release.json" ]; then
  AFK_ZOT_STORAGE=$(h template afk-hub "$DIR/chart" --namespace afk "${VALUES[@]}" --show-only templates/zot.yaml \
    | awk '/^kind: PersistentVolumeClaim/ { p = 1 } p && !done && /^ +storage: / { print $2; done = 1 }')
  export AFK_ZOT_STORAGE
  if applying; then python3 -I "$DIR/publish-release.py" "$INST" apply
  else python3 -I "$DIR/publish-release.py" "$INST" diff >&3; fi
fi

# A leader and a standby, the first time (AFK-1066, ADR 0088). The server
# running now holds no lease, so it stops before the release brings up the
# two that do: it never runs beside a leader. In mode `nfs` the values' first
# release at two replicas also mounts a ReadWriteMany claim in place of the
# single replica's disk, so the disk is copied onto it meanwhile; the old
# disk is kept, unmounted, for whoever removes it by hand. In diff mode the
# copy's Job is a line of the change set; the stop shows as the Deployment's
# move from Recreate to RollingUpdate.
RENDERED=$(h template afk-hub "$DIR/chart" --namespace afk "${VALUES[@]}")
# Each awk reading a render reads it to the end rather than exit at the first
# match: under pipefail, a writer cut off mid-render dies of SIGPIPE (141)
# and takes this script with it.
HOME_CLAIM=$(printf '%s\n' "$RENDERED" | awk '!done && /- name: home$/ { getline; getline; print $2; done = 1 }')
LEASED=$(printf '%s\n' "$RENDERED" | grep -c 'name: AFK_LEADER_LEASE' || true)
MOUNTED=$(k -n afk get deploy afk-hub -o jsonpath='{.spec.template.spec.volumes[?(@.name=="home")].persistentVolumeClaim.claimName}' 2>/dev/null || true)
LEASING_NOW=$(k -n afk get deploy afk-hub -o jsonpath='{.spec.template.spec.containers[?(@.name=="afk")].env[?(@.name=="AFK_LEADER_LEASE")].value}' 2>/dev/null || true)
COPY=
if [ -n "$HOME_CLAIM" ] && [ "$MOUNTED" = afk-home ] && [ "$HOME_CLAIM" != afk-home ]; then
  COPY=1
  python3 -I "$DIR/share-home.py" "$DIR/chart" "$INST/$AFK_HUB_VALUES" "$HOME_CLAIM" > "$TMP/share-home.yaml"
  applying || manifest < "$TMP/share-home.yaml"
fi
if applying && [ -n "$MOUNTED" ] && { [ -n "$COPY" ] || { [ "$LEASED" -gt 0 ] && [ "$LEASING_NOW" != 1 ]; }; }; then
  echo "afk's server stops first: it holds no lease, or its disk is about to be copied"
  k -n afk scale deploy/afk-hub --replicas=0
  k -n afk wait --for=delete pod -l app=afk-hub --timeout=300s
fi
if applying && [ -n "$COPY" ]; then
  echo "afk-home moves to $HOME_CLAIM: its disk is copied while the server is stopped"
  k apply -f "$TMP/share-home.yaml"
  k -n afk wait --for=condition=complete job/afk-home-share --timeout=3600s
  echo "✓ afk-home copied onto $HOME_CLAIM"
fi
# The leader goes last (AFK-5470): marked dearer to delete than the standby,
# so the rollout stops the old standby first and the lease passes once.
if applying; then bash "$DIR/lead-last.sh" "$CTX" afk || true; fi

# afk-pg's disks (AFK-9571), at the sizes read above: a pause of its reconciliation an earlier run
# left is lifted before helm runs, since helm keeps an annotation kubectl
# set. After helm, pg_grow.py brings each claim to the Cluster's size,
# detaching an instance's disks where they won't grow attached; in diff mode
# it says what the confirm may restart for a grow, after the release's block
# (an `### afk-restart` line printed here, never through restart(), whose
# apply would `rollout restart` a Cluster), and shows a grow an earlier run
# left short, or a pause it left, as a line of its own.
if applying && [ -n "$PG_SIZES" ]; then python3 -I "$DIR/pg_grow.py" resume "$CTX" afk afk-pg; fi
# afk-pg's Cluster as it stands before the release, for pg-settled.sh below
# (AFK-13985).
if applying; then PG_BEFORE=$(bash "$DIR/pg-settled.sh" digest "$CTX" afk afk-pg); fi

# Run again while CloudNativePG's webhook takes no connections (AFK-11039).
cnpg_release afk-hub afk "$DIR/chart" \
  --create-namespace "${VALUES[@]}"
# shellcheck disable=SC2086 # three words: data, WAL and instances
if [ -n "$PG_SIZES" ] && ! applying; then python3 -I "$DIR/pg_grow.py" diff "$CTX" afk afk-pg $PG_SIZES >&3; fi
applying || exit 0
# A new afk-pg's first reconcile can be stopped by its backup plugin, when
# Helm (which orders these kinds by name) makes the Cluster before the
# ObjectStore it names, and nothing reconciles it again: nudge it once.
sleep 5
if [ -z "$(k -n afk get cluster afk-pg -o jsonpath='{.status.phase}')" ]; then
  k -n afk annotate cluster afk-pg afk.dev/reconcile="$(date +%s)" --overwrite >/dev/null
fi
if [ -n "$PG_SIZES" ]; then python3 -I "$DIR/pg_grow.py" apply "$CTX" afk afk-pg; fi
# A roll of afk-pg that the release or a grow started ends inside the
# delivery (AFK-13985): best effort, it warns past its bound and goes on.
bash "$DIR/pg-settled.sh" wait "$CTX" afk afk-pg "$PG_BEFORE" || true
echo "✓ afk-hub"
echo "The door's public IP (door_ip in the installation's Terraform root), or on EKS its NLB's name:"
k -n envoy-gateway-system get svc \
  -l gateway.envoyproxy.io/owning-gateway-name=afk-hub,gateway.envoyproxy.io/owning-gateway-namespace=afk \
  -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}{.items[0].status.loadBalancer.ingress[0].hostname}{"\n"}' || true
