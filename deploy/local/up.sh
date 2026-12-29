#!/usr/bin/env bash
#
# The local sample (AFK-1427): a hub and a cell in one kind cluster on this
# machine, from this afk checkout's HEAD, for trying afk: self-signed TLS,
# and every secret beside what it guards. Its hub is the real board, its
# own secrets in OpenBao (AFK-10249).
# docs/INSTALL-local.md is the guide; deploy/local/stop.sh stops it and
# keeps everything, and deploy/local/down.sh takes it all away.
#
#   deploy/local/up.sh           bring it up, or upgrade it to HEAD
#   deploy/local/up.sh --start   start a stopped sample as it ran: nothing is
#                                built or upgraded (what a login agent runs)
#
# With AFK_LOCAL_TAILNET=1 (AFK-8589), up.sh serves the sample on this Mac's
# tailnet name through Tailscale Serve, never Funnel (tailnet.sh says how),
# while this Mac keeps https://afk.localhost:9443 (AFK-8628). Run without it,
# up.sh takes the sample off the tailnet and takes Serve's settings off.
#
# With AFK_LOCAL_BACKUPS=1 (AFK-10245), up.sh turns the nightly export on,
# into ~/afk-local-backups, or into the folder AFK_LOCAL_BACKUPS names in
# place of 1. It makes the archive's keys itself, once, and prints the two
# halves a restore needs that once. Unlike the tailnet, a run without it
# keeps the export as it was: only AFK_LOCAL_BACKUPS=0 turns it off.
#
# AFK_LOCAL_PEOPLE names colleagues by email, separated by commas or spaces
# (AFK-13408): each signs in as a Dex user of their own beside the Admin,
# with a password made at their first install, and up.sh prints the command
# that reads it. Like backups, a run without it keeps the list as it was
# (.state/people), and only AFK_LOCAL_PEOPLE=none empties it. While anyone is
# on it, the hub has no terminal of anyone's own (ADR 0083).
#
# Idempotent: rerun it after a failure, or after a commit, to rebuild the
# images and upgrade the hub and the cell to them. Either way it starts the
# node if stop.sh stopped it, and signs the sample's CA again, with its own
# key, once it has AFK_LOCAL_CA_RENEW_DAYS (30) days or fewer left (AFK-2632). It runs afk's own
# scripts wherever a hub on Azure would (cluster-base, hub, OpenBao, cell),
# with the hub directory deploy/local/hub, whose hub.env names this
# sample's issuers and OpenBao values in place of Azure's. What it does
# beyond them is what Azure gives a hub and a laptop doesn't: a cluster, a
# CA, DNS, a registry the node trusts, and an identity provider.
#
# It writes deploy/local/.state (ignored): the CA's certificate, OpenBao's
# recovery keys, the values it filled in, the export's public halves and the
# colleagues' emails.
# Nothing it makes is printed but the export's keys, as above.
#
# Behind a company's proxy (AFK-2633), hub/hub.env's AFK_PROXY, AFK_NO_PROXY
# and AFK_CA_BUNDLE, or the same names in the shell, are the installation's
# one setting for it: everything in Docker's VM and the cluster that leaves
# the machine goes through that proxy and trusts that CA. A CA alone is a
# network that re-signs TLS with no proxy to name (AFK-3817): everything
# goes straight out, trusting it. docs/INSTALL-local.md says what each is.
#
# afk's hub-wide alert sources, the disks, the server, its backups and the
# cells' gateways and agents (AFK-13422), go to the oldest product with its
# ops manager on while every product belongs to one client. To name another,
# set opsHome.product in hub/values.yaml to its slug: the hub chart renders
# it as AFK_CELL_DISK_PRODUCT (docs/INSTALL.md, Monitoring).
set -Eeuo pipefail
# Where a command stops it, the line and the command, since set -e says nothing.
trap 'echo "✗ $(basename "$0"):$LINENO: $BASH_COMMAND" >&2' ERR

case "${1:-}" in
  "") MODE=up ;;
  --start) MODE=start ;;
  *) echo "usage: $0 [--start]" >&2; exit 2 ;;
esac
LOCAL="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$LOCAL/../.." && pwd)"
STATE="$LOCAL/.state"
CLUSTER=afk-local
CTX=kind-$CLUSTER
# Kubernetes 1.37, the newest kind publishes and the version matrix passes
# (deploy/local/matrix.sh, AFK-6901). AFK_LOCAL_NODE_IMAGE names another
# kind node image, as a run of the matrix does (AFK-2628).
NODE_IMAGE=${AFK_LOCAL_NODE_IMAGE:-kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5}
# The sample's CNI (AFK-10529): Calico, whose workloads calico.yaml holds,
# and its CustomResourceDefinitions from the release's own chart, by sha256.
# Where AFK_CHARTS_DIR names a directory, as a kind copy's does, the chart
# comes from there, so nothing is fetched.
CALICO_VERSION=v3.33.1
CALICO_CRDS=crd.projectcalico.org.v1-$CALICO_VERSION.tgz
CALICO_CRDS_SHA256=47dc536203e6b68e011bdc46a518bd5c7d8b5fb0a6b97cb84734162d86230db1
# The kubelet's profile (AFK-2628): `swap` (eviction just below the
# kernel's own reclaim, and swap for Burstable pods where Docker's VM has
# swap), `qos`, the same with Memory QoS throttling, from 1.37, or `plain`,
# kind's kubelet as it comes. Unnamed, `qos` on a node at 1.37 or later and
# `swap` before it (AFK-6901). Read only when the cluster is made.
# AFK_LOCAL_THROTTLE is `qos`'s memoryThrottlingFactor: 0.4, where the
# matrix saw a session slowed past memory.high and then moved by the way
# out (AFK-3602) before the node evicted it; at the kubelet's own 0.9,
# memory.high sits above the eviction point at any size, so throttling
# never acts.
if [[ "$NODE_IMAGE" =~ :v1\.([0-9]+)\. ]] && [ "${BASH_REMATCH[1]}" -ge 37 ]; then QOS_FROM=qos; else QOS_FROM=swap; fi
KUBELET_PROFILE=${AFK_LOCAL_KUBELET:-$QOS_FROM}
THROTTLE=${AFK_LOCAL_THROTTLE:-0.4}
# AFK_LOCAL_EGRESS: the one address, inside the ranges the cell's pods are
# kept from (cells/local/values.yaml's denyCidrs, kind's own), that is this
# machine's way out: a network whose DNS answers every outside name with
# its egress appliance's private address, as a kind copy's sandbox does
# (AFK-6948). The cell's pods reach it, and the rest of its range stays denied.
EGRESS=${AFK_LOCAL_EGRESS:-}
[ -z "$EGRESS" ] || python3 -I -c 'import ipaddress, sys; ipaddress.IPv4Address(sys.argv[1])' "$EGRESS" 2>/dev/null \
  || { echo "AFK_LOCAL_EGRESS is one IPv4 address: not $EGRESS" >&2; exit 2; }
# AFK_LOCAL_LEARNED_PERCENTILE: the percentile of its products' recent use a
# Do in the cell asks (AFK-13820), a whole number from 50 to 99, where
# cells/local/values.yaml names 50. Read on every run that upgrades, never
# kept, so a run without it is back at 50; --start reads none.
PERCENTILE=${AFK_LOCAL_LEARNED_PERCENTILE:-}
[ -z "$PERCENTILE" ] || [ "$MODE" = start ] || [[ "$PERCENTILE" =~ ^[0-9]+$ && 10#$PERCENTILE -ge 50 && 10#$PERCENTILE -le 99 ]] \
  || { echo "AFK_LOCAL_LEARNED_PERCENTILE is a whole number from 50 to 99: not $PERCENTILE" >&2; exit 2; }
# AFK_LOCAL_SWAP_GIB: the swap up.sh gives Docker's VM where it has none
# (AFK-13822), in GiB, 0 for none. Unnamed, half the memory Docker reports,
# and only on a Colima VM: the 27 Nov 2026 replay saw aligned peaks reach
# 24.4 GiB of working set on a 22 GiB node, which half the VM's memory
# covers at the cost of disk alone. A Linux host's own Docker, or a kind
# copy's, gets none unless it is named, since swap there is the machine's.
SWAP_GIB=${AFK_LOCAL_SWAP_GIB:-}
[[ "$SWAP_GIB" =~ ^([0-9]+)?$ ]] || { echo "AFK_LOCAL_SWAP_GIB is a whole number of GiB, 0 for none: not $SWAP_GIB" >&2; exit 2; }
# AFK_LOCAL_INOTIFY: 1 has up.sh raise the VM's inotify limits (AFK-14078),
# 0 never. Unnamed, only on a Colima VM, as with the swap: a Linux host's
# own Docker, or a kind copy's, shares the machine's kernel, so there up.sh
# only says which limit is below its floor.
INOTIFY=${AFK_LOCAL_INOTIFY:-}
[[ "$INOTIFY" =~ ^[01]?$ ]] || { echo "AFK_LOCAL_INOTIFY is 1 to raise the VM's inotify limits, 0 never: not $INOTIFY" >&2; exit 2; }
HUB_ZOT_IP=10.96.250.10
CELL_ZOT_IP=10.96.250.12
HUB_ZOT_NAME=zot.afk.localhost
CELL_ZOT_NAME=zot.local.afk.localhost
k() { kubectl --context "$CTX" "$@"; }
h() { helm --kube-context "$CTX" "$@"; }
step() { printf '\n== %s (%s)\n' "$*" "$(date +%H:%M:%S)"; }
NODE=$CLUSTER-control-plane
RENEW_DAYS=${AFK_LOCAL_CA_RENEW_DAYS:-30}
CA_RENEWED=
# shellcheck source=tailnet.sh
. "$LOCAL/tailnet.sh"
# How long up.sh --start waits for Tailscale to come up after a login, in seconds.
TAILNET_WAIT=${AFK_LOCAL_TAILNET_WAIT:-60}
DEX_NODE_PORT=30556

# The CA's request: its name, and constraints that let it sign names under
# afk.localhost and nothing else, so trusting it trusts no other site.
ca_cnf() {
  cat <<'CNF'
[req]
distinguished_name = dn
x509_extensions = ca
prompt = no
[dn]
CN = afk local sample CA
[ca]
basicConstraints = critical, CA:true, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;DNS:afk.localhost
CNF
}

# The CA lasts 365 days. Within RENEW_DAYS of its end it is signed again for
# another 365, with the same name and the same key, read from the cluster
# into a mode-600 file deleted straight after. What it signed still chains
# to it; the browser is told to trust the new certificate.
renew_ca() {
  openssl x509 -in "$STATE/ca.crt" -noout -checkend $(( RENEW_DAYS * 86400 )) >/dev/null && return 0
  k -n cert-manager get secret afk-local-ca >/dev/null 2>&1 || return 0
  step "Renewing the sample's CA"
  local key
  key=$(umask 077 && mktemp "$STATE/ca.key.XXXXXX")
  trap 'rm -f "$key"' EXIT
  k -n cert-manager get secret afk-local-ca -o jsonpath='{.data.tls\.key}' | base64 -d > "$key"
  openssl req -x509 -new -key "$key" -days 365 -config <(ca_cnf) -out "$STATE/ca.crt.new"
  k -n cert-manager create secret tls afk-local-ca --cert="$STATE/ca.crt.new" --key="$key" \
    --dry-run=client -o yaml | k apply -f - >/dev/null
  rm -f "$key"; trap - EXIT
  mv "$STATE/ca.crt.new" "$STATE/ca.crt"
  CA_RENEWED=1
  echo "✓ renewed until $(openssl x509 -in "$STATE/ca.crt" -noout -enddate | cut -d= -f2)"
}

# What the hub and the cell agent trust beside the public CAs: the sample's
# CA, and the installation's proxy's (AFK-2633), which the cell's gateway
# and its sessions' pods trust from a ConfigMap of its own.
trust_configmaps() {
  cat "$STATE/ca.crt" ${AFK_CA_BUNDLE:+"$AFK_CA_BUNDLE"} > "$STATE/trust.pem"
  for ns in afk dex afk-cell-local; do
    k -n "$ns" create configmap afk-local-ca --from-file=ca.crt="$STATE/trust.pem" --dry-run=client -o yaml | k apply -f - >/dev/null
  done
  rm "$STATE/trust.pem"
}

# A node stop.sh stopped, or one Docker didn't bring back, is started, and
# its own units do the rest: the Zots' names, containerd, the kubelet.
start_node() {
  [ "$(docker inspect -f '{{.State.Running}}' "$NODE" 2>/dev/null)" = true ] && return 0
  docker start "$NODE" >/dev/null
  echo "✓ started $NODE"
}

wait_api() {
  for _ in $(seq 1 90); do
    k get --raw /readyz >/dev/null 2>&1 && return 0
    sleep 2
  done
  echo "the cluster's API didn't answer within 3 minutes" >&2; exit 1
}

# Swap for Docker's VM (AFK-13822): a file on the volume afk-local-swap,
# behind a loop device and dm-crypt with a key read from /dev/urandom in a
# privileged container on the node image, never written anywhere. The
# kernel forgets it at each boot of the VM, key and all, so .state/vm-swap
# keeps its size and up.sh --start, or a later up.sh, makes it again with a
# new key. Exits 0 where the swap is there, made now or before on this
# boot, and 3 where the VM has swap of its own, which up.sh leaves alone.
VM_SWAP="$STATE/vm-swap"
VM_SWAP_SH='set -eu
name=afk-local-swap f=/swap/swap
if dmsetup info "$name" >/dev/null 2>&1; then
  minor=$(dmsetup info -c --noheadings -o minor "$name" | tr -d " ")
  grep -Eq "^(/dev)?/(dm-$minor|mapper/$name) " /proc/swaps && exit 0
  dmsetup remove "$name"
fi
[ "$(wc -l < /proc/swaps)" -le 1 ] || exit 3
losetup --list --noheadings -O NAME -j "$f" | while read -r l; do losetup -d "$l"; done
rm -f "$f"
fallocate -l "$1G" "$f"
chmod 600 "$f"
loop=$(losetup --find --show --direct-io=on "$f")
key=$(od -An -tx1 -N64 /dev/urandom | tr -d " \n")
printf "0 %s crypt aes-xts-plain64 %s 0 %s 0\n" "$(blockdev --getsz "$loop")" "$key" "$loop" | dmsetup create --noudevsync "$name"
key=
dmsetup mknodes "$name"
mkswap "/dev/mapper/$name" >/dev/null
swapon "/dev/mapper/$name"'
vm_swap() { # <GiB>
  local out rc=0
  out=$(docker run --rm --privileged -v /dev:/dev -v afk-local-swap:/swap --entrypoint bash "$NODE_IMAGE" -c "$VM_SWAP_SH" vm-swap "$1" 2>&1) || rc=$?
  case $rc in
    0) echo "$1" > "$VM_SWAP"; echo "✓ $1 GiB of swap in Docker's VM, encrypted with a key made for this boot" ;;
    3) rm -f "$VM_SWAP" ;;
    *) rm -f "$VM_SWAP"
       echo "  Docker's VM has no swap, and up.sh couldn't add any: $(printf '%s\n' "$out" | tail -n 1)" ;;
  esac
}
# The VM's inotify limits (AFK-14078). Envoy opens an inotify instance for
# each watched file it reads its config and secrets from, and the gateway's
# two replicas, both uid 101 on the sample's one kernel, share the VM's
# fs.inotify.max_user_instances: past it, a replica aborts on
# `inotify_fd_ >= 0`. vm-inotify.sh, in a privileged container on the node
# image, raises each limit below its floor and never lowers one; a boot of
# the VM puts them back, so every run and --start sets them again, before
# the node starts. Where it can't, it says why and the sample comes up.
# The floors: on 14 Dec 2026 uid 101 (both gateway replicas) held 141
# instances on a client's sample and 162 on a kind copy, and root held 109
# to 119 (AFK-14078), so 1024 gives each over six times that as the cell's
# credentials and routes grow. With 1048576 watches it is what AKS sets on
# its nodes, where the hub's cells run.
INOTIFY_INSTANCES=1024 INOTIFY_WATCHES=1048576
vm_inotify() {
  local out rc=0 raise=$INOTIFY
  if [ -z "$raise" ]; then raise=0; ! on_colima || raise=1; fi
  # shellcheck disable=SC2046
  out=$(docker run --rm $([ "$raise" = 0 ] || echo --privileged) --entrypoint sh "$NODE_IMAGE" -c "$(cat "$LOCAL/vm-inotify.sh")" \
    vm-inotify /proc/sys/fs/inotify "$INOTIFY_INSTANCES" "$INOTIFY_WATCHES" $([ "$raise" = 1 ] || echo --read) 2>&1) || rc=$?
  if [ "$rc" != 0 ]; then
    echo "  Docker's VM keeps its inotify limits: up.sh couldn't set them: $(printf '%s\n' "$out" | tail -n 1)"
    return 0
  fi
  printf '%s\n' "$out" | while read -r name have want verb; do
    case $verb in
      raised) echo "✓ fs.inotify.$name in Docker's VM raised from $have to $want" ;;
      below) echo "  fs.inotify.$name in Docker's VM is $have, below the sample's $want: AFK_LOCAL_INOTIFY=1 raises it" ;;
    esac
  done
}
# Docker in a Colima VM, by its socket's path under ~/.colima.
on_colima() {
  case "${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)}" in
    */.colima/*) return 0 ;;
    *) return 1 ;;
  esac
}
# A sample made with swap gets it again after the VM's boot, at the size it
# was made with unless AFK_LOCAL_SWAP_GIB names another; 0 makes none from then on.
vm_swap_again() {
  [ -f "$VM_SWAP" ] || return 0
  local gib=${SWAP_GIB:-$(cat "$VM_SWAP")}
  if [ "$gib" = 0 ]; then rm -f "$VM_SWAP"; return 0; fi
  vm_swap "$gib"
}
# A sample being made: swap where AFK_LOCAL_SWAP_GIB names some, or on a
# Colima VM (by the Docker socket's path under ~/.colima) where it names
# none; under the `plain` kubelet, which takes none, never.
vm_swap_new() {
  local gib=$SWAP_GIB
  [ "$KUBELET_PROFILE" != plain ] || return 0
  if [ -z "$gib" ]; then
    on_colima || return 0
    gib=$(( $(docker info --format '{{.MemTotal}}' | awk '{ print $1 }') / 2147483648 ))
    [ "$gib" -ge 1 ] || gib=1
  fi
  [ "$gib" = 0 ] || vm_swap "$gib"
}

# Every pod the node's restart brought back, the charts' webhooks among
# them, running again since <the node's clock before it> and ready, before
# anything is installed over them: until the kubelet has posted, the API
# still holds each pod's status from before the restart.
wait_restarted() { # <the node's clock before its restart>
  for _ in $(seq 1 150); do
    k get pods --all-namespaces --field-selector=status.phase=Running -o json > "$STATE/pods.json"
    python3 -I - "$STATE/pods.json" "$1" <<'PY' && { rm -f "$STATE/pods.json"; return 0; }
import json, sys
pods, since = json.load(open(sys.argv[1])).get("items") or [], sys.argv[2]
sys.exit(any(not c.get("ready") or (c.get("state", {}).get("running", {}).get("startedAt") or "") < since
             for p in pods for c in p.get("status", {}).get("containerStatuses") or []))
PY
    sleep 2
  done
  rm -f "$STATE/pods.json"
  echo "the sample's pods weren't all running again within 5 minutes of its node's restart: run $0 again" >&2; exit 1
}

# Calico, applied over whatever the cluster has: its CRDs from the release's
# chart, checked against CALICO_CRDS_SHA256, then calico.yaml. Server-side,
# since a CRD this size is past what a client-side apply annotates.
calico_apply() {
  local dir sum
  dir=$(mktemp -d "$STATE/calico.XXXXXX")
  if [ -n "${AFK_CHARTS_DIR:-}" ]; then
    cp "$AFK_CHARTS_DIR/$CALICO_CRDS" "$dir/crds.tgz"
  else
    curl -fsSL -o "$dir/crds.tgz" "https://github.com/projectcalico/calico/releases/download/$CALICO_VERSION/$CALICO_CRDS"
  fi
  sum=$(shasum -a 256 "$dir/crds.tgz" 2>/dev/null || sha256sum "$dir/crds.tgz")
  if [ "${sum%% *}" != "$CALICO_CRDS_SHA256" ]; then
    rm -rf "$dir"
    echo "$CALICO_CRDS hashes ${sum%% *}, not the $CALICO_CRDS_SHA256 up.sh names" >&2; exit 1
  fi
  tar -xzf "$dir/crds.tgz" -C "$dir"
  k apply --server-side --force-conflicts -f "$dir/crd.projectcalico.org.v1/templates/calico" >/dev/null
  k wait --for=condition=Established --timeout=120s -f "$dir/crd.projectcalico.org.v1/templates/calico" >/dev/null
  rm -rf "$dir"
  k apply --server-side --force-conflicts -f "$LOCAL/calico.yaml" >/dev/null
}

# Whether the hub's door holds Dex's node port, as it does over the tailnet.
door_holds_dex_port() {
  k -n envoy-gateway-system get service afk-door -o jsonpath='{.spec.ports[*].nodePort}' 2>/dev/null | tr ' ' '\n' | grep -x "$DEX_NODE_PORT" >/dev/null
}

# Joined, and its agent has said hello since it last started.
wait_cell() {
  for _ in $(seq 1 60); do
    k -n afk-cell-local get secret afk-cell-identity >/dev/null 2>&1 \
      && k -n afk-cell-local logs deploy/afk-cell-agent -c agent 2>/dev/null | grep "hello:" >/dev/null && break
    sleep 5
  done
  "$ROOT/deploy/cell/check.sh" "$LOCAL/cells/local" joined
}

# The node's images that no container uses and that came from the sample's
# two Zots (AFK-10028): each upgrade's hub, runner and shell images, and
# each toolchain no session runs now. kind turns the kubelet's image garbage
# collection off, so nothing else frees them, and they share the one disk
# with the claims and the builder's cache. kind's own preloaded images stay,
# the local-path helper each claim's make and removal runs among them, and so
# does any image also named from anywhere else. What goes comes back from its
# Zot when a pod next asks for it.
#
# One at a time, inside one docker exec (AFK-10666): given many ids, crictl
# rmi sends them all at once, each within its 2 s default, while containerd
# deletes them one behind another, so most miss it. containerd may finish a
# removal crictl gave up on, so what went is read from the node's images after
# the removals, and an image still there is kept for the next up.sh. The step
# never stops up.sh, which is up by now.
prune_node_images() {
  docker exec "$NODE" crictl images -o json > "$STATE/node-images.json"
  docker exec "$NODE" crictl ps -a -o json > "$STATE/node-containers.json"
  local ids
  ids=$(python3 -I - "$STATE/node-images.json" "$STATE/node-containers.json" "$HUB_ZOT_NAME" "$CELL_ZOT_NAME" <<'PY'
import json, sys
images_file, containers_file, *zots = sys.argv[1:]
images = json.load(open(images_file)).get("images") or []
used = set()
for c in json.load(open(containers_file)).get("containers") or []:
    used.add(c.get("imageRef") or "")
    used.add((c.get("image") or {}).get("image") or "")
for i in images:
    names = (i.get("repoTags") or []) + (i.get("repoDigests") or [])
    if i.get("pinned") or not names or used & {i["id"], *names}:
        continue
    if all(n.split("/")[0].split(":")[0] in zots for n in names):
        print(i["id"])
PY
)
  rm -f "$STATE/node-containers.json"
  if [ -z "$ids" ]; then
    rm -f "$STATE/node-images.json"
    echo "✓ no image from the Zots is left unused on the node"
    return 0
  fi
  # shellcheck disable=SC2086
  docker exec "$NODE" sh -c 'for id; do crictl --timeout 120s rmi "$id" >/dev/null 2>&1 || true; done' sh $ids || true
  docker exec "$NODE" crictl images -o json > "$STATE/node-images-after.json" 2>/dev/null || echo '{}' > "$STATE/node-images-after.json"
  local out removed freed kept
  out=$(python3 -I - "$STATE/node-images.json" "$STATE/node-images-after.json" $ids <<'PY'
import json, sys
before_file, after_file, *ids = sys.argv[1:]
size = {i["id"]: int(i.get("size") or 0) for i in json.load(open(before_file)).get("images") or []}
after = json.load(open(after_file))
left = {i["id"] for i in after.get("images") or []} if "images" in after else set(ids)
gone = [i for i in ids if i not in left]
print(len(gone), f"{sum(size[i] for i in gone) / 2**30:.1f}", len(ids) - len(gone))
PY
)
  rm -f "$STATE/node-images.json" "$STATE/node-images-after.json"
  read -r removed freed kept <<< "$out"
  [ "$removed" = 0 ] || echo "✓ removed $removed unused images from the Zots, $freed GiB"
  [ "$kept" = 0 ] || echo "  kept $kept unused images from the Zots that couldn't be removed: the next up.sh tries them again"
}

# query_history's two roles (AFK-10248). afk-pg gets their settings, and
# set_config revoked from them, at initdb (the chart's postInitSQL), which a
# sample made before history was on never ran. So, as superuser in afk-pg's
# primary, the chart's own statements, once, wherever any doesn't hold. Then
# afk-hub restarts wherever the roles can't read the board: afk's server
# grants them at boot, and only once CloudNativePG has made both.
pg_super() {
  k -n afk exec -i "$PG_PRIMARY" -c postgres -- psql -U postgres -d "$PG_DB" -v ON_ERROR_STOP=1 -qAt
}
history_roles() {
  local sql
  sql=$(umask 077 && mktemp -d "$STATE/history.XXXXXX")
  h get manifest afk-hub --namespace afk > "$sql/manifest.yaml"
  PG_DB=$(python3 -I "$LOCAL/history-roles.py" "$sql/manifest.yaml" "$sql")
  if [ -z "$PG_DB" ]; then rm -rf "$sql"; return 0; fi
  k -n afk wait --for=condition=Ready cluster.postgresql.cnpg.io/afk-pg --timeout=600s >/dev/null
  PG_PRIMARY=$(k -n afk get cluster.postgresql.cnpg.io afk-pg -o jsonpath='{.status.currentPrimary}')
  for i in $(seq 1 90); do
    [ "$(echo "SELECT count(*) FROM pg_roles WHERE rolname IN ('afk_history', 'afk_history_client')" | pg_super)" = 2 ] && break
    [ "$i" = 90 ] && { echo "CloudNativePG made no afk_history and afk_history_client in afk-pg within 3 minutes" >&2; exit 1; }
    sleep 2
  done
  if [ "$(pg_super < "$sql/check.sql")" != 0 ]; then
    pg_super < "$sql/apply.sql" >/dev/null
    [ "$(pg_super < "$sql/check.sql")" = 0 ] || { echo "afk-pg still lacks query_history's roles' settings after applying them" >&2; exit 1; }
    echo "✓ query_history's roles' settings, applied to afk-pg once"
  fi
  if [ "$(pg_super < "$sql/grants.sql")" != 0 ]; then
    k -n afk rollout restart deployment/afk-hub >/dev/null
    k -n afk rollout status deployment/afk-hub --timeout=600s >/dev/null
    echo "✓ afk-hub restarted, to grant query_history's roles"
  fi
  rm -rf "$sql"
}

for tool in docker kind kubectl helm python3 openssl git curl; do
  command -v "$tool" >/dev/null || { echo "$tool isn't on PATH: see docs/INSTALL-local.md's What you need" >&2; exit 1; }
done
# shellcheck source=published.sh
. "$LOCAL/published.sh"
PUBLISHED=
[ -n "${AFK_LOCAL_IMAGES_FROM:-}" ] || PUBLISHED=$(published_from "$ROOT")
if [ "$MODE" = up ] && [ -z "$PUBLISHED" ]; then
  # What only a build needs: images.sh builds with buildx. A checkout of
  # afk-releases/afk pulls afk's published images, and builds nothing (AFK-12421).
  docker buildx version >/dev/null 2>&1 || { echo "Docker's buildx plugin isn't installed: see docs/INSTALL-local.md's What you need" >&2; exit 1; }
fi
# Over the tailnet (AFK-8589): this Mac's name, checked before anything
# changes, so a tailnet that can't serve it stops up.sh here.
TAILNET=
if [ "$MODE" = up ] && [ "${AFK_LOCAL_TAILNET:-}" = 1 ]; then
  TAILNET=$(tailnet_name) || exit 1
  echo "  over the tailnet, at https://$TAILNET"
fi
docker info >/dev/null 2>&1 || { echo "Docker isn't answering: start it first" >&2; exit 1; }
mkdir -p "$STATE"; chmod 700 "$STATE"
START=$(date +%s)

# The installation's proxy and its CA (AFK-2633), from hub.env or the shell.
# shellcheck disable=SC1091
. "$LOCAL/hub/hub.env"
if [ -n "${AFK_PROXY:-}" ]; then
  [[ "$AFK_PROXY" =~ ^http://[^/@]+:[0-9]+/?$ ]] || { echo "AFK_PROXY is http://host:port, a proxy taking no sign-in: not $AFK_PROXY" >&2; exit 1; }
  AFK_PROXY=${AFK_PROXY%/}
fi
[ -z "${AFK_PROXY_ADDRESS:-}" ] || python3 -I -c 'import ipaddress, sys; ipaddress.ip_address(sys.argv[1])' "$AFK_PROXY_ADDRESS" 2>/dev/null \
  || { echo "AFK_PROXY_ADDRESS is one IPv4 or IPv6 address, the proxy's: not $AFK_PROXY_ADDRESS" >&2; exit 1; }
if [ -n "${AFK_CA_BUNDLE:-}" ]; then
  # At least one certificate: a file with none still makes an empty PKCS#7.
  openssl crl2pkcs7 -nocrl -certfile "$AFK_CA_BUNDLE" 2>/dev/null | openssl pkcs7 -print_certs -noout 2>/dev/null | grep '^subject=' >/dev/null \
    || { echo "AFK_CA_BUNDLE isn't a file of PEM certificates: $AFK_CA_BUNDLE" >&2; exit 1; }
  cp "$AFK_CA_BUNDLE" "$STATE/install-ca.pem"
  AFK_CA_BUNDLE="$STATE/install-ca.pem"
else
  rm -f "$STATE/install-ca.pem"
fi
export AFK_PROXY AFK_NO_PROXY AFK_CA_BUNDLE
# The nightly export (AFK-2636): to a folder on this machine's own disk,
# outside Docker's VM. AFK_LOCAL_BACKUPS is its switch (AFK-10245): 1 turns
# it on into ~/afk-local-backups, a folder turns it on into that folder, and
# 0 turns it off. Where it was last put stays in .state/backups.env, with the
# public halves of the keys the switch made, so a run that leaves it out
# never stops backups. Keys hub.env names, export.sh --new-keys's, are used
# as they are, and the switch makes none.
BACKUPS="$HOME/afk-local-backups"
SWITCH=
NAMED_FOLDER=
case "${AFK_LOCAL_BACKUPS:-}" in
  "") ;;
  0) SWITCH=off ;;
  1) SWITCH=on ;;
  *) SWITCH=on; NAMED_FOLDER=1; BACKUPS=$AFK_LOCAL_BACKUPS ;;
esac
# The person's own group may write it, and so the export's pod, which runs
# as uid 1000 and joins that group as the node sees it (AFK-10245).
mkdir -p "$BACKUPS"; chmod 770 "$BACKUPS"
BACKUPS="$(cd "$BACKUPS" && pwd)"
if { [ -n "${AFK_EXPORT_ARCHIVE_KEY:-}" ] && [ -z "${AFK_EXPORT_SIGNING_KEY:-}" ]; } || { [ -z "${AFK_EXPORT_ARCHIVE_KEY:-}" ] && [ -n "${AFK_EXPORT_SIGNING_KEY:-}" ]; }; then
  echo "hub.env names one of AFK_EXPORT_ARCHIVE_KEY and AFK_EXPORT_SIGNING_KEY: an export needs both, as export.sh --new-keys printed them" >&2
  exit 1
fi
# The installation's time zone (AFK-10249), an IANA name the hub's TZ takes.
if [ -n "${AFK_TIME_ZONE:-}" ]; then
  python3 -I -c 'import sys, zoneinfo; zoneinfo.ZoneInfo(sys.argv[1])' "$AFK_TIME_ZONE" 2>/dev/null \
    || { echo "AFK_TIME_ZONE is an IANA time zone, such as Europe/Paris: not $AFK_TIME_ZONE" >&2; exit 1; }
fi
BACKUPS_ENV="$STATE/backups.env"
LOCAL_BACKUPS=""
LOCAL_ARCHIVE_KEY=""
LOCAL_SIGNING_KEY=""
# shellcheck disable=SC1090
[ ! -f "$BACKUPS_ENV" ] || . "$BACKUPS_ENV"
[ -z "$SWITCH" ] || LOCAL_BACKUPS=$SWITCH
# hub.env's keys first; else the switch's own.
if [ -z "${AFK_EXPORT_ARCHIVE_KEY:-}" ] && [ -n "$LOCAL_ARCHIVE_KEY" ]; then
  AFK_EXPORT_ARCHIVE_KEY=$LOCAL_ARCHIVE_KEY
  AFK_EXPORT_SIGNING_KEY=$LOCAL_SIGNING_KEY
fi
# Keys are made, after OpenBao's set-up below, where the switch is on and no key is named.
MAKE_KEYS=""
[ "$LOCAL_BACKUPS" != on ] || [ -n "${AFK_EXPORT_ARCHIVE_KEY:-}" ] || MAKE_KEYS=1
# Their private half is printed for a person's eyes alone: never into a
# pipe, a log or an agent's capture, so only to a terminal.
if [ "$MODE" = up ] && [ -n "$MAKE_KEYS" ] && [ ! -t 1 ]; then
  echo "AFK_LOCAL_BACKUPS=1 makes the export's keys and prints the archive key's private half once, so it runs only in a terminal: run it there, not through a pipe or into a log. Nothing was installed and no key was made." >&2
  exit 1
fi
# The hub's export, from both public halves: scheduled where the node mounts
# the backups folder, and by hand alone where it doesn't, with the remake
# that gives it one: an export, down.sh, up.sh and an import, keeping the
# files in .state the import's OpenBao needs (AFK-10245).
export_values() {
  printf '\nexport:\n  archiveKey: "%s"\n  signingKey: "%s"\n  keep: 7\n' "$AFK_EXPORT_ARCHIVE_KEY" "$AFK_EXPORT_SIGNING_KEY" >> "$STATE/hub-values.yaml"
  if [ -n "$BACKUPS_MOUNTED" ]; then
    printf '  schedule: "%s"\n  hostPath: /afk-backups\n  hostPathGroup: %s\n' "${AFK_EXPORT_SCHEDULE:-0 3 * * *}" "$BACKUPS_GID" >> "$STATE/hub-values.yaml"
    echo "  the nightly export writes to $BACKUPS at ${AFK_EXPORT_SCHEDULE:-0 3 * * *} (cron), keeping the last seven"
    [ -n "$BACKUPS_WRITABLE" ] \
      || echo "  ✗ but the export's user (uid 1000, in the folder's group $BACKUPS_GID as the node sees it) can't write to $BACKUPS, so no archive will be written: Docker's VM must share the folder writably (docs/INSTALL-local.md, Backups, and restoring)" >&2
    return 0
  fi
  local keep="openbao-init.txt"
  [ ! -f "$BACKUPS_ENV" ] || keep="$keep backups.env"
  cat <<REMAKE
  no nightly export: this cluster was made before the backups folder, so only
  export.sh exports, by hand. To remake it with one, keeping everything:
    deploy/hub/export.sh deploy/local/hub --out $BACKUPS/remake.afkmove
    mkdir -p ~/afk-local-keep && (cd deploy/local/.state && cp $keep ~/afk-local-keep/)
    deploy/local/down.sh
    deploy/local/up.sh
    deploy/hub/import.sh deploy/local/hub $BACKUPS/remake.afkmove
    cp ~/afk-local-keep/* deploy/local/.state/ && rm -f deploy/local/.state/openbao-cells.done deploy/local/.state/openbao-board.done
    deploy/local/up.sh
  The nightly export then runs with the same keys (docs/INSTALL-local.md, Backups, and restoring).
REMAKE
}
# What the switch says, kept mode 600: public halves alone, never a private one.
save_backups() {
  ( umask 077; printf 'LOCAL_BACKUPS=%s\nLOCAL_ARCHIVE_KEY="%s"\nLOCAL_SIGNING_KEY="%s"\n' "$LOCAL_BACKUPS" "$LOCAL_ARCHIVE_KEY" "$LOCAL_SIGNING_KEY" > "$BACKUPS_ENV" )
}
# The colleagues (AFK-13408), kept mode 600 in .state/people, one lowercased
# email a line, never in the repo, which is public. A run without the
# setting, and up.sh --start, keep the list; a list replaces it, and none
# empties it. Checked before anything changes.
PEOPLE_FILE="$STATE/people"
if [ "$MODE" = up ] && [ -n "${AFK_LOCAL_PEOPLE:-}" ]; then
  people=$(python3 -I - "$AFK_LOCAL_PEOPLE" <<'PY'
import re, sys
given = sys.argv[1].strip()
listed = []
for email in ([] if given == "none" else re.split(r"[\s,]+", given.lower())):
    if not email:
        continue
    if not re.fullmatch(r"[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+", email):
        sys.exit(f"AFK_LOCAL_PEOPLE names colleagues by email, separated by commas or spaces, or is none: not {email}")
    if email == "admin@afk.localhost":
        sys.exit("AFK_LOCAL_PEOPLE names the colleagues beside the Admin, so never admin@afk.localhost")
    if email not in listed:
        listed.append(email)
print("\n".join(listed))
PY
  ) || exit 1
  ( umask 077; [ -z "$people" ] && : > "$PEOPLE_FILE" || printf '%s\n' "$people" > "$PEOPLE_FILE" )
fi
PEOPLE=()
if [ -s "$PEOPLE_FILE" ]; then
  while IFS= read -r p; do [ -z "$p" ] || PEOPLE+=("$p"); done < "$PEOPLE_FILE"
fi
PEOPLE_N=${#PEOPLE[@]}
# What goes past the proxy inside the cluster: the sample's own names, then the installation's list.
CLUSTER_NO_PROXY=".localhost${AFK_NO_PROXY:+,$AFK_NO_PROXY}"
if [ -n "${AFK_PROXY:-}" ]; then
  echo "  through $AFK_PROXY${AFK_CA_BUNDLE:+, trusting $AFK_CA_BUNDLE}"
elif [ -n "${AFK_CA_BUNDLE:-}" ]; then
  echo "  trusting $AFK_CA_BUNDLE, with no proxy"
fi

# ---------------------------------------------------------------------------
if [ "$MODE" = start ]; then
  # Back as it ran: nothing is built, installed or upgraded. What the
  # cluster holds (the CoreDNS rewrite, OpenBao's seal key, every volume)
  # came through the stop with it.
  kind get clusters 2>/dev/null | grep -x "$CLUSTER" >/dev/null \
    || { echo "there's no sample here to start: run $0 to make one" >&2; exit 1; }
  step "The cluster"
  vm_swap_again
  vm_inotify
  start_node
  wait_api
  renew_ca
  if [ -n "$CA_RENEWED" ]; then
    docker cp "$STATE/ca.crt" "$NODE:/usr/local/share/ca-certificates/afk-local.crt"
    docker exec "$NODE" sh -c 'update-ca-certificates >/dev/null 2>&1 && systemctl restart containerd'
    trust_configmaps
  fi
  k wait --for=condition=Ready node --all --timeout=300s >/dev/null
  k -n kube-system rollout status deployment/coredns --timeout=300s >/dev/null
  echo "✓ $CTX"
  step "The hub"
  # OpenBao is ready only once its static seal has unsealed it.
  k -n openbao wait --for=condition=Ready pod/openbao-0 --timeout=300s >/dev/null
  k -n afk wait --for=condition=Ready cluster.postgresql.cnpg.io/afk-pg --timeout=600s >/dev/null
  k -n afk rollout status deployment/zot --timeout=300s >/dev/null
  k -n afk rollout status deployment/afk-hub --timeout=600s >/dev/null
  echo "✓ OpenBao unsealed, afk-pg, the Zot and afk-hub"
  step "The cell"
  k -n afk-cell-local rollout status deployment/afk-cell-agent --timeout=300s >/dev/null
  wait_cell
  URL=https://afk.localhost:9443
  if [ -f "$TAILNET_STATE" ]; then
    # Serve again what stop.sh took off, once Tailscale is up after a login.
    step "The tailnet"
    SERVED=$(cat "$TAILNET_STATE")
    for _ in $(seq 1 "$TAILNET_WAIT"); do
      TAILNET=$(tailnet_name 2>/dev/null) && break
      sleep 1
    done
    [ -n "$TAILNET" ] || TAILNET=$(tailnet_name) || exit 1
    if [ "$TAILNET" != "$SERVED" ]; then
      echo "this Mac's tailnet name is $TAILNET now, not $SERVED: run AFK_LOCAL_TAILNET=1 $0 to serve the sample there" >&2
      exit 1
    fi
    tailnet_serve
    echo "✓ served at https://$TAILNET"
    URL=https://$TAILNET
  fi
  printf '\n✓ afk'"'"'s local sample is back, in %s s: %s\n' $(( $(date +%s) - START )) "$URL"
  [ -z "$CA_RENEWED" ] || echo "  Its CA was renewed: trust $STATE/ca.crt again (docs/INSTALL-local.md, step 2)."
  exit 0
fi

# ---------------------------------------------------------------------------
step "The sample's CA"
# One CA for every certificate in the sample, which the browser is told to
# trust (ca_cnf). Its key goes into the cluster (below) and is then deleted
# here.
if [ ! -f "$STATE/ca.crt" ]; then
  openssl ecparam -name prime256v1 -genkey -noout -out "$STATE/ca.key" 2>/dev/null
  chmod 600 "$STATE/ca.key"
  openssl req -x509 -new -key "$STATE/ca.key" -days 365 -config <(ca_cnf) -out "$STATE/ca.crt"
fi
echo "✓ $STATE/ca.crt"

# ---------------------------------------------------------------------------
step "The cluster"
if ! kind get clusters 2>/dev/null | grep -x "$CLUSTER" >/dev/null; then
  vm_swap_new
  vm_inotify
  # The backups folder, mounted into the node, where the nightly export writes (AFK-2636).
  sed "/^  - role: control-plane\$/a\\
\    extraMounts:\\
\      - { hostPath: \"$BACKUPS\", containerPath: /afk-backups }
" "$LOCAL/kind.yaml" > "$STATE/kind.yaml"
  case "$KUBELET_PROFILE" in
    plain) ;;
    swap|qos)
      # Kubernetes' swap guide: evict slightly below vm.min_free_kbytes, where
      # the kernel starts reclaiming and swapping, so a pod swaps before it is
      # evicted, and is evicted before the OOM killer comes. A soft threshold
      # with a grace period evicts first where pressure lasts. Disk signals
      # stay at kind's own 0%. Under `qos` a session past memory.high slows,
      # and the hub moves one stalled there for 10 minutes (AFK-3602).
      # LimitedSwap only where the VM has swap, up.sh's own (vm_swap_new) or
      # the VM's: under it the kubelet refuses every resize in place of a
      # Burstable pod ("In-place resize of containers with swap is not
      # supported", 1.34 to 1.37), so without swap to gain, NoSwap keeps
      # sessions growing where they are.
      MIN_FREE_KB=$(docker run --rm --entrypoint cat "$NODE_IMAGE" /proc/sys/vm/min_free_kbytes)
      HARD_KB=$((MIN_FREE_KB * 9 / 10))
      # Where AFK_LOCAL_MEMORY_GIB is less than Docker reports, as in a kind
      # copy, whose pod's limit is below its node's memory, the kubelet
      # evicts as a machine of that size would: each threshold is raised by
      # the difference, and the node's allocatable falls by it (AFK-6901).
      HELD_KB=$(python3 -I -c 'import sys; print(max(0, int(sys.argv[1].split()[0]) // 1024 - int(float(sys.argv[2] or 0) * 1048576)) if sys.argv[2] else 0)' \
        "$(docker info --format '{{.MemTotal}}')" "${AFK_LOCAL_MEMORY_GIB:-}")
      SWAP=NoSwap
      if [ "$(docker run --rm --entrypoint cat "$NODE_IMAGE" /proc/swaps | wc -l)" -gt 1 ]; then SWAP=LimitedSwap; fi
      QOS=""
      if [ "$KUBELET_PROFILE" = qos ]; then
        # Memory QoS sets memory.high, where the kernel throttles a pod
        # before its limit; it needs cgroup v2, and 1.37's kubelet (AFK-2628).
        MINOR=$(printf '%s' "$NODE_IMAGE" | sed -n 's/^[^:]*:v1\.\([0-9][0-9]*\)\..*/\1/p')
        [ "${MINOR:-0}" -ge 37 ] || { echo "AFK_LOCAL_KUBELET=qos needs a node image at 1.37 or later: $NODE_IMAGE" >&2; exit 1; }
        [[ "$THROTTLE" =~ ^(0\.[0-9]+|1(\.0+)?)$ ]] || { echo "AFK_LOCAL_THROTTLE is a factor from 0 to 1: not $THROTTLE" >&2; exit 1; }
        QOS="    featureGates:
      MemoryQoS: true
    memoryThrottlingFactor: $THROTTLE
"
      fi
      echo "  kubelet: swap $SWAP, hard eviction below ${HARD_KB}Ki${QOS:+, Memory QoS throttling at $THROTTLE}"
      [ "$HELD_KB" -eq 0 ] || echo "  kubelet: $((HELD_KB / 1024)) MiB held back, past AFK_LOCAL_MEMORY_GIB"
      cat >> "$STATE/kind.yaml" <<KUBELET
kubeadmConfigPatches:
  - |
    kind: KubeletConfiguration
${QOS}    failSwapOn: false
    memorySwap:
      swapBehavior: $SWAP
    evictionHard:
      memory.available: "$((HARD_KB + HELD_KB))Ki"
      nodefs.available: "0%"
      nodefs.inodesFree: "0%"
      imagefs.available: "0%"
    evictionSoft:
      memory.available: "$((524288 + HELD_KB))Ki"
    evictionSoftGracePeriod:
      memory.available: "1m30s"
KUBELET
      ;;
    *) echo "AFK_LOCAL_KUBELET=$KUBELET_PROFILE isn't a profile: plain, swap or qos" >&2; exit 1 ;;
  esac
  # kind hands the node, and so containerd's pulls, the proxy it is made with.
  if [ -n "${AFK_PROXY:-}" ]; then
    HTTP_PROXY=$AFK_PROXY HTTPS_PROXY=$AFK_PROXY NO_PROXY="localhost,127.0.0.1,$CLUSTER_NO_PROXY" \
      kind create cluster --name "$CLUSTER" --image "$NODE_IMAGE" --config "$STATE/kind.yaml"
  else
    kind create cluster --name "$CLUSTER" --image "$NODE_IMAGE" --config "$STATE/kind.yaml"
  fi
else
  vm_swap_again
  vm_inotify
fi
start_node
wait_api
# The CA's key lives in the cluster alone once it is made (below). A cluster
# gone while .state was kept (a Docker reset, `kind delete cluster`) took it,
# and OpenBao with it, whose recovery keys .state still holds: the sample
# can't come back from that, and Dex would wait on a certificate nothing
# issues (AFK-11865). An API error reading the Secret stops the run as one.
ca_secret=$(k -n cert-manager get secret afk-local-ca --ignore-not-found -o name)
if [ -z "$ca_secret" ] && [ ! -f "$STATE/ca.key" ]; then
  echo "✗ the kind cluster that held the sample's CA key and OpenBao is gone, and $STATE was kept: run deploy/local/down.sh, then deploy/local/up.sh, and trust the new $STATE/ca.crt (docs/INSTALL-local.md, step 2)" >&2
  [ ! -f "$BACKUPS_ENV" ] \
    || echo "  To keep the nightly export's keys, copy $BACKUPS_ENV out before down.sh, and back (mkdir -p $STATE) before up.sh" >&2
  exit 1
fi
renew_ca
# A cluster made before the nightly export has no backups folder in its node:
# kind mounts one only as it makes a cluster, from the folder named then.
BACKUPS_MOUNTED=""
docker exec "$NODE" test -d /afk-backups 2>/dev/null && BACKUPS_MOUNTED=1
# The folder's group as the node sees it, which a VM's mount may map from
# the host's (Colima's does), and whether the export's user, in that group,
# can write there: the export pod meets the folder as this does.
BACKUPS_GID=""
BACKUPS_WRITABLE=""
if [ -n "$BACKUPS_MOUNTED" ]; then
  BACKUPS_GID=$(docker exec "$NODE" stat -c %g /afk-backups)
  docker exec "$NODE" setpriv --reuid=1000 --regid=1000 --groups="$BACKUPS_GID" \
    sh -c 'touch /afk-backups/.afk-write-check && rm /afk-backups/.afk-write-check' 2>/dev/null && BACKUPS_WRITABLE=1
fi
if [ -n "$BACKUPS_MOUNTED" ]; then
  MOUNTED_FROM=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/afk-backups"}}{{.Source}}{{end}}{{end}}' "$NODE" 2>/dev/null || true)
  if [ -n "$MOUNTED_FROM" ] && [ "$MOUNTED_FROM" != "$BACKUPS" ]; then
    [ -z "$NAMED_FOLDER" ] \
      || echo "  archives go to $MOUNTED_FROM, the folder this cluster mounted when it was made, not $BACKUPS: only a new cluster takes another (down.sh, then up.sh)"
    BACKUPS=$MOUNTED_FROM
  fi
fi
# The node pulls the hub's and the cell's images from their Zots by name, as
# an AKS node does through the zone's records: their names in its hosts
# file, at their fixed ClusterIPs, and the sample's CA in its trust, with
# the installation's proxy's CA where it has one (AFK-2633).
docker cp "$STATE/ca.crt" "$NODE:/usr/local/share/ca-certificates/afk-local.crt"
if [ -n "${AFK_CA_BUNDLE:-}" ]; then
  docker cp "$AFK_CA_BUNDLE" "$NODE:/usr/local/share/ca-certificates/afk-install.crt"
else
  docker exec "$NODE" rm -f /usr/local/share/ca-certificates/afk-install.crt
fi
# Docker rewrites a node's hosts file each time it starts, so the names go in
# from a unit of the node's own, before containerd, at every boot.
docker exec -i "$NODE" sh -c 'cat > /etc/systemd/system/afk-zot-hosts.service' <<UNIT
[Unit]
Description=The local sample's Zot names (AFK-1427)
Before=containerd.service
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'grep -q zot.afk.localhost /etc/hosts || { echo "$HUB_ZOT_IP zot.afk.localhost"; echo "$CELL_ZOT_IP zot.local.afk.localhost"; } >> /etc/hosts'
[Install]
WantedBy=multi-user.target
UNIT
docker exec "$NODE" sh -c "
  update-ca-certificates >/dev/null 2>&1
  systemctl daemon-reload && systemctl enable --now afk-zot-hosts.service >/dev/null 2>&1
  systemctl restart containerd"
# The sample's CNI (AFK-10529): Calico, which holds every pod to its
# NetworkPolicies from the moment its network is made. A sample made with
# kind's own kindnet, whose policy missed pods made after its first sync, is
# moved to it in place: kindnet's DaemonSet and CNI config go, and the node
# restarts, as stop.sh and up.sh --start would restart it, so every pod's
# network is made again under Calico. Its volumes stay. Where kindnet is
# still there after, or Calico isn't ready, up.sh stops rather than leave a
# sample whose sessions reach past the cell's gateway.
calico_apply
KINDNET=""
k -n kube-system get daemonset kindnet >/dev/null 2>&1 && KINDNET=1
k -n kube-system rollout status daemonset/calico-node --timeout=300s >/dev/null
if [ -n "$KINDNET" ]; then
  echo "  moving the sample from kindnet to Calico: the node restarts once"
  k -n kube-system delete daemonset kindnet --wait=true >/dev/null
  k -n kube-system delete clusterrolebinding,clusterrole,serviceaccount kindnet --ignore-not-found >/dev/null
  docker exec "$NODE" rm -f /etc/cni/net.d/10-kindnet.conflist
  RESTART=$(docker exec "$NODE" date -u +%Y-%m-%dT%H:%M:%SZ)
  docker stop "$NODE" >/dev/null
  start_node
  wait_api
  k -n kube-system rollout status daemonset/calico-node --timeout=300s >/dev/null
  wait_restarted "$RESTART"
fi
k wait --for=condition=Ready node --all --timeout=300s >/dev/null
if k -n kube-system get daemonset kindnet >/dev/null 2>&1 || docker exec "$NODE" test -e /etc/cni/net.d/10-kindnet.conflist; then
  echo "kindnet is still in the sample after its move to Calico, so its sessions' egress isn't held: run $0 again" >&2; exit 1
fi
if [ -n "$KINDNET" ]; then echo "✓ Calico $CALICO_VERSION, in kindnet's place"; else echo "✓ Calico $CALICO_VERSION"; fi
# The cluster's own DNS: each *.afk.localhost name to what answers it in the
# cluster, so a pod reaches the door, Dex and the Zots at the names the
# browser uses. More specific names first: CoreDNS takes the first rewrite.
# And every AAAA query answered here, with no records (AFK-15203): the
# cluster is IPv4-only, so no name needs one, and a VM whose resolver stalls
# AAAA would otherwise have CoreDNS answer SERVFAIL, which fails Node's
# dns.lookup of every outside name. Each edit has a check of its own, so a
# sample made before either takes the one it lacks.
COREFILE=$(k -n kube-system get configmap coredns -o jsonpath='{.data.Corefile}')
CHANGED=$COREFILE
if [[ $CHANGED != *afk.localhost* ]]; then
  REWRITES='    rewrite name exact zot.afk.localhost zot.afk.svc.cluster.local\
    rewrite name exact zot.local.afk.localhost zot.afk-cell-local.svc.cluster.local\
    rewrite name exact dex.afk.localhost dex.dex.svc.cluster.local\
    rewrite name regex ^(.+\\.)?afk\\.localhost\\.$ afk-door.envoy-gateway-system.svc.cluster.local answer auto'
  CHANGED=$(printf '%s\n' "$CHANGED" | sed "/^ *ready$/a\\
$REWRITES
")
fi
if [[ $CHANGED != *"template IN AAAA"* ]]; then
  CHANGED=$(printf '%s\n' "$CHANGED" | sed "/^ *ready$/a\\
    template IN AAAA . { rcode NOERROR }
")
fi
if [ "$CHANGED" != "$COREFILE" ]; then
  printf '%s\n' "$CHANGED" > "$STATE/Corefile"
  k -n kube-system create configmap coredns --from-file=Corefile="$STATE/Corefile" --dry-run=client -o yaml | k apply -f - >/dev/null
  k -n kube-system rollout restart deployment/coredns >/dev/null
  rm "$STATE/Corefile"
fi
k -n kube-system rollout status deployment/coredns --timeout=120s >/dev/null
KUBE_VERSION=$(k version -o json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["serverVersion"]["gitVersion"])')
echo "✓ $CTX, Kubernetes $KUBE_VERSION"

# The namespaces the sample's CA reaches, made before the charts that use them.
for ns in cert-manager afk dex afk-cell-local afk-terraform openbao; do
  k create namespace "$ns" --dry-run=client -o yaml | k apply -f - >/dev/null
done
if [ -f "$STATE/ca.key" ]; then
  k -n cert-manager create secret tls afk-local-ca --cert="$STATE/ca.crt" --key="$STATE/ca.key" \
    --dry-run=client -o yaml | k apply -f - >/dev/null
  rm "$STATE/ca.key"
fi
trust_configmaps
if [ -n "${AFK_CA_BUNDLE:-}" ]; then
  k -n afk-cell-local create configmap afk-install-ca --from-file=ca.crt="$AFK_CA_BUNDLE" --dry-run=client -o yaml | k apply -f - >/dev/null
fi
# OpenBao's static seal key, made once and kept in the cluster alone.
if ! k -n openbao get secret openbao-seal >/dev/null 2>&1; then
  openssl rand -hex 32 | tr -d '\n' | k -n openbao create secret generic openbao-seal --from-file=key=/dev/stdin >/dev/null
fi

# ---------------------------------------------------------------------------
step "The cluster base"
"$ROOT/deploy/cluster-base/install.sh" "$LOCAL/hub"
# The sample's parts outside the bundle, kind's volume provisioner and Dex,
# in afk-platform beside the rest, so the kubelet evicts sessions before the
# sample's only sign-in and its disks (AFK-10872).
DEX_CLASS=(--set priorityClassName=afk-platform)
# Dex's colleagues (AFK-13408), in a values file of their own beside the rest.
{
  if [ "$PEOPLE_N" -eq 0 ]; then echo "people: []"; else echo "people:"; printf '  - "%s"\n' "${PEOPLE[@]}"; fi
} > "$STATE/dex-people.yaml"
DEX_CLASS+=(-f "$STATE/dex-people.yaml")
k -n local-path-storage patch deployment local-path-provisioner --type merge \
  -p '{"spec":{"template":{"spec":{"priorityClassName":"afk-platform"}}}}' >/dev/null

# ---------------------------------------------------------------------------
step "Sign-in: Dex"
# Over the tailnet the door takes Dex's node port, and the browser reaches
# Dex through it at the tailnet name (AFK-8589). Switching back, the door
# holds that port until the hub's upgrade below, so Dex takes it after that.
DEX_SET=(${DEX_CLASS[@]+"${DEX_CLASS[@]}"})
DEX_PORT_LATER=
if [ -n "$TAILNET" ]; then
  DEX_SET+=(--set-string "tailnet=$TAILNET")
else
  if [ -f "$TAILNET_STATE" ]; then
    tailnet_off
    rm -f "$TAILNET_STATE"
  fi
  if door_holds_dex_port; then
    DEX_SET+=(--set nodePort=0)
    DEX_PORT_LATER=1
  fi
fi
# --reset-values, since helm reuses the last install's values where an
# upgrade gives none: the nodePort=0 or tailnet a switch left would stay.
h upgrade --install dex "$LOCAL/dex" --namespace dex --wait --timeout 5m --reset-values ${DEX_SET[@]+"${DEX_SET[@]}"} >/dev/null
if [ -n "$TAILNET" ]; then
  echo "✓ Dex, reached at https://$TAILNET:5556/dex"
elif [ -n "$DEX_PORT_LATER" ]; then
  echo "✓ Dex, back on 127.0.0.1:5556 once the hub's door gives that port up"
else
  echo "✓ Dex at https://dex.afk.localhost:5556/dex"
fi
[ "$PEOPLE_N" -eq 0 ] || echo "  with $PEOPLE_N colleague(s) beside the Admin, each a user of their own"

# ---------------------------------------------------------------------------
if [ -n "$PUBLISHED" ]; then step "afk's images, as afk published ${PUBLISHED:0:12}"
else step "afk's images, from $(git -C "$ROOT" rev-parse --short=12 HEAD)"; fi
"$LOCAL/images.sh"
# shellcheck disable=SC1091
. "$STATE/images.env"

# The cell's chart runs the agent from the image images.sh built (AFK-7337),
# or, as afk published it, is the release's own package, which names its
# agent already (AFK-12421): publish.sh and the cell's install take it as it is.
if [ -n "${CHART_TGZ:-}" ]; then
  CHART_VERSION=$(tar -xzOf "$CHART_TGZ" afk-cell/Chart.yaml | sed -n 's/^version: *//p')
  CHART_DIGEST="sha256:$(shasum -a 256 "$CHART_TGZ" | cut -d' ' -f1)"
  export AFK_CELL_CHART=$CHART_TGZ
else
  read -r CHART_VERSION CHART_DIGEST < <(AFK_AGENT_IMAGE="$AGENT_IMAGE" "$ROOT/deploy/cell/package.sh")
fi
# While colleagues are on the sample, no terminal of anyone's own (AFK-13408):
# a shell pod shares the one node with the cell's sessions only on a
# one-person sample (ADR 0083), so the digest is the chart's own empty one.
[ "$PEOPLE_N" -eq 0 ] || SHELL_DIGEST='""'
sed -e "s|__HUB_DIGEST__|$HUB_DIGEST|" -e "s|__SHELL_DIGEST__|$SHELL_DIGEST|" -e "s|__RUNNER__|$RUNNER|" -e "s|__TOOLCHAIN__|$TOOLCHAIN|" \
  -e "s|__CHART_VERSION__|$CHART_VERSION|" -e "s|__CHART_DIGEST__|$CHART_DIGEST|" \
  "$LOCAL/hub/values.yaml" > "$STATE/hub-values.yaml"
# A person's terminal reaches this machine's way out too (AFK-10884), on 443
# alone, since the hub chart's shell pods refuse every private range.
if [ -n "$EGRESS" ]; then
  awk -v way="$EGRESS/32" '{ print } /^shells:$/ { print "  wayOut: \"" way "\"" }' "$STATE/hub-values.yaml" > "$STATE/hub-values.yaml.new" \
    && mv "$STATE/hub-values.yaml.new" "$STATE/hub-values.yaml"
  [ "$PEOPLE_N" -gt 0 ] || echo "✓ a person's terminal reaches $EGRESS on 443, this machine's way out"
fi
[ "$PEOPLE_N" -eq 0 ] || echo "  no terminal of anyone's own while colleagues are on the sample (docs/INSTALL-local.md, Colleagues)"
# The nightly export (AFK-2636), once both public halves are named: at 03:00
# (AFK_EXPORT_SCHEDULE), into the backups folder, keeping the last seven.
[ -z "$SWITCH" ] || save_backups
if [ "$LOCAL_BACKUPS" = off ]; then
  echo "  the nightly export is off (AFK_LOCAL_BACKUPS=0); its keys are kept, and AFK_LOCAL_BACKUPS=1 turns it on again"
elif [ -n "${AFK_EXPORT_ARCHIVE_KEY:-}" ]; then
  export_values
elif [ -z "$MAKE_KEYS" ]; then
  echo "  no nightly export: AFK_LOCAL_BACKUPS=1 turns it on (docs/INSTALL-local.md, Backups, and restoring)"
fi
if [ -n "${AFK_TIME_ZONE:-}" ]; then
  printf '\ntimeZone: "%s"\n' "$AFK_TIME_ZONE" >> "$STATE/hub-values.yaml"
fi
# The real board (AFK-10249). A hub that has run as a fixture board moves its
# secrets out of files into OpenBao at its first boot as the real board, so an
# export is taken first where the hub has one; where it has none, the move
# waits, and the hub stays a fixture board this run, unless
# AFK_LOCAL_MOVE_WITHOUT_EXPORT=1 says to go on without.
MOVE=
MOVE_HELD=
WAS_REAL=$(k -n afk get deploy afk-hub -o jsonpath='{.spec.template.spec.containers[?(@.name=="afk")].env[?(@.name=="AFK_REAL_BOARD")].value}' --ignore-not-found 2>/dev/null || true)
if k -n afk get deploy afk-hub >/dev/null 2>&1 && [ "$WAS_REAL" != true ]; then
  if k -n afk get cronjob afk-export >/dev/null 2>&1; then
    MOVE=1
  elif [ "${AFK_LOCAL_MOVE_WITHOUT_EXPORT:-}" = 1 ]; then
    MOVE=1
    echo "  the board's secrets move into OpenBao with no export first, as AFK_LOCAL_MOVE_WITHOUT_EXPORT=1 says"
  else
    MOVE_HELD=1
    sed -i.bak 's/^realBoard: true$/realBoard: false/' "$STATE/hub-values.yaml" && rm -f "$STATE/hub-values.yaml.bak"
    echo "  the hub stays a fixture board this run: its secrets move into OpenBao only after an export (below)"
  fi
fi
# Over the tailnet (AFK-8589): the board and designs at the tailnet name too
# (door.alias, AFK-8628), designs on the node port Dex gives up. The issuer
# stays, so every sign-in is the same person.
if [ -n "$TAILNET" ]; then
  python3 -I - "$STATE/hub-values.yaml" "$TAILNET" "$DEX_NODE_PORT" <<'PY'
import re, sys
path, name, dex_port = sys.argv[1:]
text = open(path).read()
for pattern, line in [
    (r"(?m)^  port: 9443$", "  port: 9443\n  alias:\n"
        f"    name: {name}\n    designsPort: 8443\n    authorizationEndpoint: https://{name}:5556/dex/auth\n"
        "  extraListeners:\n    - { name: dex, hostname: dex.afk.localhost, port: 8443 }"),
    (r"(?m)^( +)- \{ port: 443, nodePort: 30443 \}$", lambda m: f"{m[0]}\n{m[1]}- {{ port: 8443, nodePort: {dex_port} }}"),
]:
    text, n = re.subn(pattern, line, text)
    assert n == 1, f"hub/values.yaml no longer has the line up.sh serves the tailnet with: {pattern}"
open(path, "w").write(text)
PY
fi
# The cell's values as cells/local/cell.env names them: values.yaml, sized
# to the VM (AFK-2673). The cell places its sessions by Kubernetes on its one
# node, which can't grow, so the hub hands a Do over only while the reserve
# stays free beside the sessions there for roles, Verifies and checks
# (AFK-10246), each Do at its product's learned size: so up.sh sizes no Do
# and counts none (AFK-11092). The sessions' memory is what the node holds
# beside the requests of the sample's own parts, BASE_MIB (10.9 GiB, each
# asking its limit, as the version matrix read every pod on the node but
# the sessions, kube-system's and Dex's among them, AFK-6901, and 1 GiB more
# for the server's 3 GiB, AFK-10249, and Calico's 288 MiB in place of
# kindnet's 50, AFK-10529; with the 256 MiB a person's terminal asks for,
# AFK-8591: one for the Admin's, with no priority of its own, so counted
# beside the Dos; with colleagues there is none, AFK-13408), and nothing
# more, so the hub hands over no more than the scheduler places. A VM that
# leaves no room for one conversation there is refused. AFK_LOCAL_MEMORY_GIB
# and AFK_LOCAL_CPUS count less than Docker reports, and the kubelet holds
# back the rest (above). query_history's pools add nothing: their backends
# are held within afk-pg's memory limit, whose request is its limit
# (AFK-10248). Each Do asks its product's use at the percentile values.yaml
# names, or AFK_LOCAL_LEARNED_PERCENTILE in its place (AFK-13820): the cell
# reports it, and the hub reads the product's learned size there at it.
read -r VM_BYTES VM_CPUS < <(docker info --format '{{.MemTotal}} {{.NCPU}}')
python3 -I - "$LOCAL/cells/local/values.yaml" "$STATE/cell-values.yaml" \
  "${AFK_LOCAL_MEMORY_GIB:-}" "${AFK_LOCAL_CPUS:-}" "$VM_BYTES" "$VM_CPUS" "$EGRESS" "${AFK_PROXY:-}" "$PERCENTILE" <<'PY'
import ipaddress, re, sys
src, out, mem_gib, cpus, vm_bytes, vm_cpus, egress, proxy, percentile = sys.argv[1:]
BASE_MIB, CONVERSATION_MIB = 11208, 1536
mem_mib = int(float(mem_gib) * 1024) if mem_gib else int(vm_bytes) // (1024 * 1024)
cpus = int(cpus or vm_cpus)
text = open(src).read()
reserve = re.search(r"(?m)^  reserve: (\d+)Mi$", text)
assert reserve, "cells/local/values.yaml no longer has the reserve up.sh sizes beside"
kept = int(reserve[1])
sessions = mem_mib - BASE_MIB
if sessions < CONVERSATION_MIB:
    sys.exit(f"{mem_mib / 1024:.1f} GiB leaves the cell's sessions {max(0, sessions)} MiB beside the sample's own {BASE_MIB / 1024:.1f} GiB, "
             f"less than one conversation's {CONVERSATION_MIB} MiB: give the VM at least 16 GiB (docs/INSTALL-local.md, How many Dos it runs at once)")
# Less the reserve, it is what the hub hands Dos over in, at their learned sizes.
text, n = re.subn(r"(?m)^(sessions:\n  memory: ).*$", rf"\g<1>{sessions}Mi", text)
assert n == 1, "cells/local/values.yaml no longer has the line up.sh sizes"
if percentile:
    text, n = re.subn(r"(?m)^(  learnedPercentile: ).*$", rf"\g<1>{int(percentile)}", text)
    assert n == 1, "cells/local/values.yaml no longer has the percentile up.sh sets"
# AFK_LOCAL_EGRESS, and AFK_PROXY's host where it is an address, out of the
# range that holds each, as the ranges that cover the rest: a company proxy
# inside kind's ranges is the cell's way out as much as an appliance is.
def take_out(text, addr, what, always):
    way = ipaddress.ip_network(addr + "/32")
    deny = re.search(r"(?m)^(  denyCidrs: \[)(.*)(\])$", text)
    assert deny, "cells/local/values.yaml no longer names the cell's denyCidrs"
    cidrs, held = [], False
    for c in (x.strip() for x in deny[2].split(",")):
        n = ipaddress.ip_network(c)
        if way.subnet_of(n) and n != way:
            cidrs += [str(r) for r in sorted(n.address_exclude(way))]
            held = True
        else:
            cidrs.append(c)
    if held or always:
        print(f"✓ the cell's pods reach {addr}, {what}")
    return text[:deny.start(2)] + ", ".join(cidrs) + text[deny.end(2):]
if egress:
    text = take_out(text, egress, "this machine's way out", True)
host = re.match(r"http://([^/@:]+):", proxy)
try:
    addr = ipaddress.IPv4Address(host[1]) if host else None
except ValueError:
    addr = None
if addr and str(addr) != egress:
    text = take_out(text, str(addr), "the installation's proxy", False)
open(out, "w").write(text)
print(f"✓ {sessions / 1024:.1f} GiB for sessions in {mem_mib / 1024:.1f} GiB and {cpus} CPUs, Dos at their learned sizes, keeping {kept / 1024:.1f} GiB for roles, Verifies and checks")
PY
# Behind the installation's proxy (AFK-2633), afk's server reaches the
# internet through it, and the cell's gateway, Zot and BuildKit chain
# through it, trusting its CA. With a CA and no proxy, a network that
# re-signs TLS transparently (AFK-3817), they go straight out trusting it.
if [ -n "${AFK_PROXY:-}" ]; then
  NO_PROXY_YAML="[$(printf '%s' "$CLUSTER_NO_PROXY" | sed -e 's/[^,][^,]*/"&"/g' -e 's/,/, /g')]"
  printf '\nproxy:\n  url: "%s"\n  noProxy: %s\n' "$AFK_PROXY" "$NO_PROXY_YAML" >> "$STATE/hub-values.yaml"
  printf '\nupstream:\n  proxy: "%s"\n  noProxy: %s\n  caConfigMap: "%s"\n' "$AFK_PROXY" "$NO_PROXY_YAML" \
    "${AFK_CA_BUNDLE:+afk-install-ca}" >> "$STATE/cell-values.yaml"
elif [ -n "${AFK_CA_BUNDLE:-}" ]; then
  printf '\nupstream:\n  caConfigMap: afk-install-ca\n' >> "$STATE/cell-values.yaml"
fi
# A person's terminal behind them too (AFK-8593): the hub chart's
# shells.proxyEgress, the proxy's one address and port, which its shell pods
# reach past their blocked ranges (AFK_PROXY's host where it is an address,
# else AFK_PROXY_ADDRESS), and shells.caBundle, the certificates in
# AFK_CA_BUNDLE alone, never the sample's own CA beside them.
python3 -I - "$STATE/hub-values.yaml" "${AFK_PROXY:-}" "${AFK_PROXY_ADDRESS:-}" "${AFK_CA_BUNDLE:-}" <<'PY'
import ipaddress, re, sys
out, proxy, named, ca = sys.argv[1:]
lines = []
if proxy:
    host, port = re.match(r"http://\[?([^/@\]]+?)\]?:([0-9]+)$", proxy).groups()
    try:
        addr = str(ipaddress.ip_address(host))
    except ValueError:
        addr = named
    if addr:
        lines += ["  proxyEgress:", f'    address: "{addr}"', f"    port: {int(port)}"]
        print(f"✓ the sample's terminal reaches the proxy at {addr}:{port}")
    else:
        print(f"  the sample's terminal reaches {host} only where it is at a public address: AFK_PROXY_ADDRESS names its address otherwise")
if ca:
    certs = re.findall(r"-----BEGIN CERTIFICATE-----\n.*?\n-----END CERTIFICATE-----", open(ca).read().replace("\r\n", "\n"), re.S)
    lines += ["  caBundle: |"] + ["    " + l for l in "\n".join(certs).split("\n")]
if lines:
    text = open(out).read()
    text, n = re.subn(r"(?m)^shells:\n", lambda m: m[0] + "\n".join(lines) + "\n", text, count=1)
    assert n == 1, "hub/values.yaml no longer has the shells: block up.sh writes under"
    open(out, "w").write(text)
PY
# MutatingAdmissionPolicy is GA from 1.36: before it, as on a node the
# version matrix runs at 1.34 (AFK-6901), the cell places its pods by its
# agent's webhook instead, as a cluster that serves none does.
if [[ "$KUBE_VERSION" =~ ^v1\.([0-9]+)\. ]] && [ "${BASH_REMATCH[1]}" -lt 36 ]; then
  printf '\npool:\n  placeByPolicy: false\n' >> "$STATE/cell-values.yaml"
  echo "  Kubernetes $KUBE_VERSION has no MutatingAdmissionPolicy: the cell places its pods by its agent's webhook"
fi

# OpenBao set up for the board (AFK-10249): jwt-board trusting the key afk's
# server makes at boot, and the policies it signs in to. Again whenever
# board.py or that key changes; before cells.py, as board.py says.
openbao_board() {
  local mark pub
  pub=$(k -n afk exec deploy/afk-hub -c afk -- cat /data/secrets/openbao-jwt.pub.pem 2>/dev/null) || return 0
  mark=$( { cat "$ROOT/deploy/hub/openbao/board.py"; printf '%s' "$pub"; } | { shasum -a 256 2>/dev/null || sha256sum; })
  mark=${mark%% *}
  [ "$(cat "$STATE/openbao-board.done" 2>/dev/null)" != "$mark" ] || return 0
  awk 'n < 2 && sub(/^  [0-9]\. /, "") { n++; print }' "$STATE/openbao-init.txt" \
    | python3 -I "$ROOT/deploy/hub/openbao/board.py" --context "$CTX" --keys-stdin --yes > /dev/null
  echo "$mark" > "$STATE/openbao-board.done"
  echo "✓ OpenBao set up for the board"
}

if [ -n "$MOVE" ] && k -n afk get cronjob afk-export >/dev/null 2>&1; then
  step "An export, before the board's secrets move into OpenBao"
  "$ROOT/deploy/hub/export.sh" "$LOCAL/hub" --out "$BACKUPS/afk-local-before-openbao-$(date -u +%Y%m%dT%H%M%SZ).afkmove"
fi
# A sample whose OpenBao is set up already trusts the board's key before its
# first boot as the real board, so the move starts at once.
if [ -s "$STATE/openbao-init.txt" ] && [ -z "$MOVE_HELD" ]; then
  openbao_board
fi
MOVE_SINCE=$(date +%s)

# ---------------------------------------------------------------------------
step "The hub"
"$ROOT/deploy/hub/install.sh" "$LOCAL/hub"
# The hub's Zot is the hub chart's own, so afk's images go into it once it
# answers, and the server, waiting on its image, starts after them.
k -n afk rollout status deployment/zot --timeout=300s
"$LOCAL/images.sh" push
"$ROOT/deploy/cell/publish.sh" "$LOCAL/hub" >/dev/null
k -n afk rollout status deployment/afk-hub --timeout=600s
echo "✓ afk-hub"
if [ -n "$DEX_PORT_LATER" ]; then
  # Envoy Gateway drops the tailnet listener's port from the door's Service
  # a moment after the upgrade, and Dex takes it back then.
  for _ in $(seq 1 60); do door_holds_dex_port || break; sleep 2; done
  h upgrade --install dex "$LOCAL/dex" --namespace dex --wait --timeout 5m --reset-values ${DEX_CLASS[@]+"${DEX_CLASS[@]}"} >/dev/null
  echo "✓ Dex back at https://dex.afk.localhost:5556/dex"
fi
# With the terminal off, the hub's upgrade above takes afk-shells away, and
# its pods with it; any pod the old server made before it stopped goes too,
# and the run waits for the namespace to go, so the run that puts the
# terminal back never meets it still terminating (AFK-13408).
if [ "$PEOPLE_N" -gt 0 ]; then
  k -n afk-shells delete pods --all --ignore-not-found >/dev/null
  k wait --for=delete namespace/afk-shells --timeout=300s >/dev/null
fi
history_roles

# OpenBao, initialised once: on a hub these are a person's commands, because
# its recovery keys exist in the clear. Here the keys stay in .state.
if [ ! -s "$STATE/openbao-init.txt" ]; then
  k -n openbao wait --for=jsonpath='{.status.phase}'=Running pod/openbao-0 --timeout=300s >/dev/null
  ( umask 077; python3 -I "$ROOT/deploy/hub/openbao/init.py" --context "$CTX" > "$STATE/openbao-init.txt" )
  echo "✓ OpenBao initialised; its recovery keys are in $STATE/openbao-init.txt"
fi
[ -n "$MOVE_HELD" ] || openbao_board
# Again whenever cells.py changes, as an upgrade to HEAD needs: its mark is the
# script's own hash (AFK-2634's PKI mount reached samples set up before it).
CELLS_MARK=$(shasum -a 256 "$ROOT/deploy/hub/openbao/cells.py" 2>/dev/null || sha256sum "$ROOT/deploy/hub/openbao/cells.py")
CELLS_MARK=${CELLS_MARK%% *}
if [ "$(cat "$STATE/openbao-cells.done" 2>/dev/null)" != "$CELLS_MARK" ]; then
  awk 'n < 2 && sub(/^  [0-9]\. /, "") { n++; print }' "$STATE/openbao-init.txt" \
    | python3 -I "$ROOT/deploy/hub/openbao/cells.py" --context "$CTX" --keys-stdin > /dev/null
  echo "$CELLS_MARK" > "$STATE/openbao-cells.done"
  echo "✓ OpenBao set up for cells"
fi

# The export's keys, made once where the switch is on and none are named
# (AFK-10245): the archive key here, with this machine's openssl, and the
# signing key in OpenBao, by move.py with the recovery keys above. The
# archive key's private half is only ever in this shell's memory: printed
# once with the signing key's public half, which an import asks for too,
# and kept nowhere. Then the hub is installed again with its export.
if [ -n "$MAKE_KEYS" ]; then
  step "The nightly export's keys"
  # No trace of the private half, even under bash -x.
  XTRACE=""
  case $- in *x*) XTRACE=1 ;; esac
  { set +x; } 2>/dev/null
  ARCHIVE_PRIVATE=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 2>/dev/null | sed '/-----/d' | tr -d '\n')
  PEM="PRIVATE KEY"
  ARCHIVE_PUBLIC=$( { echo "-----BEGIN $PEM-----"; printf '%s' "$ARCHIVE_PRIVATE" | fold -w 64; echo; echo "-----END $PEM-----"; } \
    | openssl pkey -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')
  [ ${#ARCHIVE_PUBLIC} -ge 500 ] || { echo "openssl made no RSA key: nothing was made" >&2; exit 1; }
  if ! MOVED=$(AFK_MOVE_RECOVERY_KEYS=<(awk 'n < 2 && sub(/^  [0-9]\. /, "") { n++; print }' "$STATE/openbao-init.txt") \
    python3 -I "$ROOT/deploy/hub/openbao/move.py" --context "$CTX" new-keys 2>&1); then
    printf '%s\n' "$MOVED" | grep -vE '^  [A-Za-z0-9+/]{40,}=*$' >&2 || true
    echo "the signing key wasn't made, so the export isn't on. Where OpenBao already holds one (export.sh --new-keys made it, or an import brought it), name both public halves in hub/hub.env as docs/INSTALL-local.md says" >&2
    exit 1
  fi
  printf '%s\n' "$MOVED" | grep -E '^(✓|·)' || true
  SIGNING_PUBLIC=$(printf '%s\n' "$MOVED" | sed -nE 's/^  ([A-Za-z0-9+/]{40,}=*)$/\1/p' | tail -1)
  [ -n "$SIGNING_PUBLIC" ] || { echo "move.py printed no signing key's public half" >&2; exit 1; }
  LOCAL_ARCHIVE_KEY=$ARCHIVE_PUBLIC LOCAL_SIGNING_KEY=$SIGNING_PUBLIC
  AFK_EXPORT_ARCHIVE_KEY=$ARCHIVE_PUBLIC AFK_EXPORT_SIGNING_KEY=$SIGNING_PUBLIC
  save_backups
  # printf, a builtin, and never a here-document or here-string: bash before 5.1, as macOS's
  # /bin/bash 3.2, writes a here-document's body to a file in TMPDIR (AFK-10245).
  printf '%s\n' "" \
    "  The nightly export's keys. Keep both in your password manager now: they are" \
    "  printed this once, here and nowhere else, and no archive opens without them." \
    "" \
    "  The archive key's private half (\"afk local archive key\"):" \
    "" \
    "    $ARCHIVE_PRIVATE" \
    "" \
    "  The signing key's public half (\"afk local signing key\"):" \
    "" \
    "    $SIGNING_PUBLIC" \
    "" \
    "  Once both are saved, clear this terminal's scrollback (Cmd-K in macOS" \
    "  Terminal), which the terminal may keep on disk." \
    ""
  unset ARCHIVE_PRIVATE MOVED
  [ -z "$XTRACE" ] || set -x
  export_values
  "$ROOT/deploy/hub/install.sh" "$LOCAL/hub"
  k -n afk rollout status deployment/afk-hub --timeout=600s
  echo "✓ the nightly export is on"
fi

# ---------------------------------------------------------------------------
step "The cell"
# Its first install joins it with a token minted in the hub's own pod; a
# rerun upgrades it to the chart this checkout packages. The agent's own
# image reaches the cell's Zot through the agent a rerun finds running, and
# on a first install by a copy from the hub's Zot, signed in with a builder
# password install.sh mints into this file and deletes once done (AFK-7337).
AFK_AGENT_IMAGE="$AGENT_IMAGE" AFK_CELL_ZOT_BUILDER_FILE="$STATE/zot-builder" "$ROOT/deploy/cell/install.sh" "$LOCAL/cells/local"
wait_cell

# ---------------------------------------------------------------------------
step "The node's old images"
prune_node_images

# ---------------------------------------------------------------------------
# What the move into OpenBao left on afk-home (AFK-10249): each file whose
# secret OpenBao now holds, named by the server's record of its move, which
# it writes once a boot's move ends. Deleting them is the person's.
if [ -n "$MOVE" ]; then
  step "The board's secrets in OpenBao"
  RECORD=
  for _ in $(seq 1 60); do
    RECORD=$(k -n afk exec deploy/afk-hub -c afk -- cat /data/secrets/openbao-moved.json 2>/dev/null) \
      && printf '%s' "$RECORD" | python3 -I -c 'import datetime, json, sys; at = json.load(sys.stdin)["at"]; sys.exit(datetime.datetime.fromisoformat(at.replace("Z", "+00:00")).timestamp() < int(sys.argv[1]))' "$MOVE_SINCE" && break
    RECORD=
    sleep 5
  done
  if [ -z "$RECORD" ]; then
    echo "afk's server hasn't finished moving the board's secrets into OpenBao within 5 minutes: its log says why (kubectl --context $CTX -n afk logs deploy/afk-hub -c afk | grep openbao-boot)" >&2
    exit 1
  fi
  read -r -a MOVED < <(printf '%s' "$RECORD" | python3 -I -c 'import json, sys; print(" ".join(json.load(sys.stdin)["files"]))')
  read -r -a UNMOVED < <(printf '%s' "$RECORD" | python3 -I -c 'import json, sys; print(" ".join(json.load(sys.stdin)["failed"]))')
  LEFT=()
  if [ ${#MOVED[@]} -gt 0 ]; then
    while IFS= read -r f; do [ -n "$f" ] && LEFT+=("$f"); done < <(k -n afk exec deploy/afk-hub -c afk -- sh -c 'for f; do [ -e "$f" ] && echo "$f"; done; true' sh "${MOVED[@]}")
  fi
  echo "✓ the board's secrets are in OpenBao"
  if [ ${#UNMOVED[@]} -gt 0 ]; then
    echo "  These stay in files, since they couldn't be moved (the server's log says why):"
    printf '    %s\n' "${UNMOVED[@]}"
  fi
  if [ ${#LEFT[@]} -gt 0 ]; then
    echo "  These files on afk-home hold secrets OpenBao now holds too. Nothing reads them, and up.sh deletes none:"
    printf '    %s\n' "${LEFT[@]}"
    echo "  Once you've checked every model account in Settings, delete them with:"
    echo "    kubectl --context $CTX -n afk exec deploy/afk-hub -c afk -- rm -f ${LEFT[*]}"
  fi
fi

# Each colleague's email and the command that reads their password, never
# the password itself (AFK-13408).
colleagues() {
  [ "$PEOPLE_N" -gt 0 ] || return 0
  echo
  echo "  Each colleague signs in by their email, with a password this reads; give it"
  echo "  them yourself, and their roles on People (docs/INSTALL-local.md, Colleagues):"
  local email secret
  for email in "${PEOPLE[@]}"; do
    secret=dex-person-$(python3 -I -c 'import hashlib, sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest()[:10])' "$email")
    echo "    $email"
    echo "      kubectl --context $CTX -n dex get secret $secret -o jsonpath='{.data.password}' | base64 -d; echo"
  done
}

# ---------------------------------------------------------------------------
URL=https://afk.localhost:9443
if [ -n "$TAILNET" ]; then
  step "The tailnet"
  # Kept first, so stop.sh and down.sh take off whatever Serve took.
  echo "$TAILNET" > "$TAILNET_STATE"
  tailnet_serve
  URL=https://$TAILNET
  echo "✓ served at $URL, designs at :8443 and sign-in at :5556 on the tailnet, and at https://afk.localhost:9443 on this Mac"
fi

END=$(date +%s)
cat <<DONE

✓ afk's local sample is up, in $(( (END - START) / 60 )) min.

  Trust the sample's CA once (docs/INSTALL-local.md says how):  $STATE/ca.crt
  Then open $URL and sign in as admin@afk.localhost, whose
  password is:
    kubectl --context $CTX -n dex get secret dex-admin -o jsonpath='{.data.password}' | base64 -d; echo
$(colleagues)

  A cell starts paused at its first hello, until its fence is probed. Assign
  the client to it (docs/INSTALL-local.md, step 4.1), then run, from this
  checkout:
    deploy/cell/check.sh deploy/local/cells/local routes
  and press Resume in Settings › Cells once it ends in ✓.
DONE
[ -z "$CA_RENEWED" ] || echo "  Its CA was renewed: trust $STATE/ca.crt again (docs/INSTALL-local.md, step 2)."
if [ -n "$MOVE_HELD" ] && [ -n "$MAKE_KEYS" ]; then
  # The switch turned the export on this run (AFK-10245), so the next run exports and then moves.
  cat >&2 <<HELD

✗ The hub is still a fixture board, its secrets in files. It becomes the
  real board, its secrets moved into OpenBao, once an export is taken first.
  Its nightly export is on now, so run $0 once more: it exports, then moves.
HELD
  exit 1
elif [ -n "$MOVE_HELD" ]; then
  cat >&2 <<HELD

✗ The hub is still a fixture board, its secrets in files. It becomes the
  real board, its secrets moved into OpenBao, once an export is taken first,
  and it has no export set up. Either turn its nightly export on, which
  exports and then moves, in a terminal:
    AFK_LOCAL_BACKUPS=1 $0
  then run $0 once more; or move without an export:
    AFK_LOCAL_MOVE_WITHOUT_EXPORT=1 $0
HELD
  exit 1
fi
