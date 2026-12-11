#!/usr/bin/env bash
#
# A full copy's install (AFK-3161): afk's own cluster-base, hub and cell, at
# this commit, on the throwaway AKS cluster afk made for the copy, as the
# local sample (deploy/local/up.sh) puts them on kind. afk runs it in its
# install Job (src/lib/delivery/throwaway-job.ts, copyInstallJob), from this
# commit's tree, as the copy's cluster-admin and reaching nothing but the
# copy's API server, in two phases:
#
#   AFK_COPY_PHASE=base  the copy's CA, its nodes' and its DNS's names for
#                        the Zots, the cluster base, Dex and the hub, until
#                        the hub's Zot answers
#   AFK_COPY_PHASE=rest  once afk has copied the commit's images into that
#                        Zot: the hub, OpenBao set up, and the cell joined
#   AFK_COPY_PHASE=cell  after an installation's move into the copy: the
#                        cell joined to the imported hub again, as a first
#                        install's join (AFK-10931), run by afk's `rejoin`
#                        move Job (src/lib/environments/copy-moves.ts)
#   AFK_COPY_PHASE=deliver on a copy installed at another commit, once afk
#                        has copied this commit's images into the hub's
#                        Zot: this commit delivered into it as afk's
#                        deliveries change a hub and a cell (AFK-13415),
#                        cluster-base, then the hub, each diffed, applied
#                        and checked, the cell agent's own upgrade to the
#                        chart the new hub names waited for, then the
#                        cell's fence, as its fence delivery runs; run by
#                        afk's `deliver` Job (copy-moves.ts)
#
# What the Job hands it: KUBECONFIG (context `copy`), AFK_COPY_SOURCES (the
# packed charts and manifests deploy/copy/sources.json names, each under a
# directory of its own, a large one in parts), AFK_COPY_IMAGES (the images
# and chart afk copied in, as release.json names them, by name), and
# AFK_COPY_API, the copy's API host; AFK_COPY_EGRESS, the sandbox's egress
# appliance, where the copy's apply named it; AFK_COPY_SEAL, in the rest
# phase, the key OpenBao's recovery keys are handed back sealed to
# (deploy/copy/seal.py, AFK-10068); and in the base phase the copy's CA
# and its Dex user's password, made on afk's side, beside the kubeconfig. It runs on COPY_TOOLS_IMAGE
# (bash, kubectl, helm, curl and python3; no openssl). Nothing it makes is
# printed, and nothing in it is a secret of afk's: the copy's CA, OpenBao's
# seal key, Dex's password and its cell Zot's builder password are the
# copy's alone, and die with it.
set -euo pipefail

COPY="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$COPY/../.." && pwd)"
STATE="$COPY/.state"
CTX=copy
HUB_ZOT_IP=10.0.240.10
CELL_ZOT_IP=10.0.240.12
k() { kubectl --context "$CTX" "$@"; }
h() { helm --kube-context "$CTX" "$@"; }
step() { printf '\n== %s (%s)\n' "$*" "$(date +%H:%M:%S)"; }
# A rollout wait that, where it times out, says why (AFK-7908): each of the
# workload's pods not ready, with every container still waiting and its
# message, and the newest warnings on them, last in the output afk keeps.
rollout() {
  local ns=$1 what=$2 timeout=$3
  k -n "$ns" rollout status "$what" --timeout="$timeout" >/dev/null && return 0
  echo "✗ $ns/$what didn't roll out in $timeout:"
  # By file, since a namespace's pods outgrow an argument list.
  k -n "$ns" get "$what" -o json > "$STATE/why-workload.json" || true
  k -n "$ns" get pods -o json > "$STATE/why-pods.json" || true
  k -n "$ns" get events --field-selector type=Warning -o json > "$STATE/why-events.json" || true
  python3 -I - "$STATE/why-workload.json" "$STATE/why-pods.json" "$STATE/why-events.json" <<'PY' || true
import json, sys
w, pods, events = (json.load(open(a)) for a in sys.argv[1:4])
want = w["spec"]["selector"].get("matchLabels", {})
mine = [p for p in pods["items"] if all(p["metadata"].get("labels", {}).get(k) == v for k, v in want.items())]
names = {p["metadata"]["name"] for p in mine}
# A pull's message names the image first and why it failed last.
cut = lambda m: (m or "").strip() if len((m or "").strip()) <= 400 else m.strip()[:120] + " … " + m.strip()[-260:]
for p in mine:
    st = p.get("status", {})
    print(f"  pod {p['metadata']['name']} on {p['spec'].get('nodeName', 'no node')}: {st.get('phase', 'unknown')}")
    for c in st.get("initContainerStatuses", []) + st.get("containerStatuses", []):
        why = c.get("state", {}).get("waiting") or c.get("state", {}).get("terminated")
        if why and not c.get("ready") and why.get("reason") not in (None, "Completed", "PodInitializing"):
            print(f"    {c['name']}: {why.get('reason')}: {cut(why.get('message'))}")
seen = [e for e in events["items"] if e.get("involvedObject", {}).get("name") in names]
seen.sort(key=lambda e: e.get("lastTimestamp") or e.get("eventTime") or "")
for e in seen[-6:]:
    print(f"    {e['involvedObject']['name']} {e.get('reason')} x{e.get('count') or 1}: {cut(e.get('message'))}")
if not mine:
    print("  none of its pods left")
PY
  return 1
}
# egress_out: the cell's values with the sandbox's egress appliance taken out
# of the denyCidrs range that holds it, as the ranges that cover the rest of
# it. The sandbox's DNS answers each name on its allow-list with the
# appliance's address, so it is the copy's way out: the cell's pods reach it
# as a hosted cell's reach the internet, and every other address of that
# range stays denied. Nothing changes where no range holds it.
egress_out() {
  python3 -I - "$1" "$2" <<'PY'
import ipaddress, re, sys
path, out = sys.argv[1], ipaddress.ip_network(sys.argv[2] + "/32")
text = open(path).read()
m = re.search(r"^(  denyCidrs: \[)(.*)(\])$", text, re.M)
if not m:
    sys.exit(f"{path} names no denyCidrs")
cidrs = []
for c in (x.strip() for x in m.group(2).split(",")):
    n = ipaddress.ip_network(c)
    cidrs += [str(r) for r in sorted(n.address_exclude(out))] if out.subnet_of(n) and n != out else [c]
open(path, "w").write(text[:m.start(2)] + ", ".join(cidrs) + text[m.end(2):])
PY
}
CREDENTIAL=${AFK_COPY_CREDENTIAL:-/credential}
# The tools image (COPY_TOOLS_IMAGE) has sha256sum alone, where cluster-base's
# and the cell's installs call shasum -a 256.
if ! command -v shasum >/dev/null; then
  shasum() { [ "${1:-}" = -a ] && shift 2; sha256sum "$@"; }
  export -f shasum
fi
mkdir -p "$STATE"; chmod 700 "$STATE"
: "${AFK_COPY_PHASE:?no phase}"

# The packed sources, in one directory, a file in parts put back together;
# the cell phase reads neither them nor the images, since its hub runs.
if [ "$AFK_COPY_PHASE" != cell ]; then
  : "${AFK_COPY_IMAGES:?no images}"
  CHARTS="$STATE/charts"
  # shellcheck source=sources.sh
  . "$COPY/sources.sh"
  unpack_sources "$CHARTS" "$ROOT/deploy/copy/sources.json"
  export AFK_CHARTS_DIR="$CHARTS"
fi

# What afk copied into the hub's Zot: each image's reference there, by name.
image() { python3 -I -c 'import json,sys; e={i["name"]: i for i in json.loads(sys.argv[1])}[sys.argv[2]]; print(e[sys.argv[3]])' "$AFK_COPY_IMAGES" "$1" "$2"; }

# The cell's values as this copy's cluster reads them: the cell's agent
# reaches the API server at its private address alone, which denyCidrs
# holds, so the values name it, and the sandbox's egress appliance is let
# out of the range that holds it. A join and a fence delivery read them.
cell_values() {
  API_SERVER=$(k -n default get endpointslices -l kubernetes.io/service-name=kubernetes -o jsonpath='{.items[0].endpoints[0].addresses[0]}')
  [[ "$API_SERVER" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "✗ the kubernetes Service has no endpoint address: '$API_SERVER'"; exit 1; }
  sed -i "s|__API_SERVER__|$API_SERVER|" "$COPY/cells/copy/values.yaml"
  [ -z "${AFK_COPY_EGRESS:-}" ] || egress_out "$COPY/cells/copy/values.yaml" "$AFK_COPY_EGRESS"
}

# Lines an agent or the hub said, shaped like a token or a PEM body cut to
# <cut>, and none naming a password or a secret. busybox's sed has no I, so
# grep drops the lines.
quiet() { sed -E 's/[A-Za-z0-9_+\/=-]{24,}(\.[A-Za-z0-9_+\/=-]{8,})*/<cut>/g' | grep -viE 'password|secret|bearer' | cut -c1-400 || true; }

# The cell, joined to the hub (AFK-3161): its chart, at version $1, pulled
# from the hub's Zot, installed by deploy/cell/install.sh with a join token
# it mints in the hub's pod, and checked joined. The rest phase's last step,
# and the whole of the cell phase's rejoin.
join_cell() {
  step "The cell"
  # Its chart as the release built it, from the hub's Zot, which the hub names.
  PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  k -n afk port-forward svc/zot "$PORT:443" >/dev/null 2>&1 & PF=$!
  trap 'kill $PF 2>/dev/null || true' EXIT
  for _ in $(seq 1 30); do case "$(curl -sk -o /dev/null -w '%{http_code}' "https://127.0.0.1:$PORT/v2/" || true)" in [1-4][0-9][0-9]) break ;; esac; sleep 1; done
  helm pull "oci://127.0.0.1:$PORT/afk/charts/afk-cell" --version "$1" --insecure-skip-tls-verify --destination "$STATE" >/dev/null
  kill $PF 2>/dev/null || true
  cell_values
  CELL_CHART="$STATE/afk-cell-$1.tgz"
  # The agent's own image (AFK-4677) reaches the new cell's Zot through
  # install.sh, which mints the Zot's builder password into this file for the
  # copy and deletes it once done (AFK-7337): the cell's Zot syncs afk/**
  # through the agent, so the new agent could never pull it itself.
  AFK_CELL_ZOT_BUILDER_FILE="$STATE/zot-builder" AFK_CELL_CHART="$CELL_CHART" "$ROOT/deploy/cell/install.sh" "$COPY/cells/copy"
  for _ in $(seq 1 60); do
    k -n afk-cell-copy get secret afk-cell-identity >/dev/null 2>&1 \
      && k -n afk-cell-copy logs deploy/afk-cell-agent -c agent 2>/dev/null | grep "hello:" >/dev/null && break
    sleep 5
  done
  # Where the agent hasn't joined, the last of what it and the hub said of it,
  # with anything shaped like a token cut and no line naming a password or a
  # secret.
  if ! k -n afk-cell-copy get secret afk-cell-identity >/dev/null 2>&1; then
    echo "✗ the cell's agent hasn't joined. Its pods:"
    k -n afk-cell-copy get pods -o wide 2>&1 | cut -c1-200
    echo "the namespace's newest warnings:"
    k -n afk-cell-copy get events --field-selector type=Warning --sort-by=.lastTimestamp 2>&1 | tail -12 | quiet
    echo "its last lines:"
    k -n afk-cell-copy logs deploy/afk-cell-agent -c agent --tail=40 2>&1 | quiet
    echo "its last life's last lines:"
    k -n afk-cell-copy logs deploy/afk-cell-agent -c agent --previous --tail=20 2>&1 | quiet
    echo "the hub's last lines on cells:"
    k -n afk logs deploy/afk-hub -c afk --tail=2000 2>&1 | grep -iE 'cell|join|hello' | tail -20 | quiet
  fi
  "$ROOT/deploy/cell/check.sh" "$COPY/cells/copy" joined
}

# The hub's values, from the images afk copied in.
hub_values() {
  sed -e "s|__HUB_DIGEST__|$(image hub digest)|" \
    -e "s|__RUNNER__|afk/runner:$(image runner tag)|" \
    -e "s|__BUILDER__|afk/builder:$(image builder tag)|" \
    -e "s|__TOOLCHAIN__|afk/default:$(image default tag)@$(image default digest)|" \
    -e "s|__CHART_VERSION__|$(image chart version)|" \
    -e "s|__CHART_DIGEST__|$(image chart sha256)|" \
    "$COPY/hub/values.yaml" > "$STATE/hub-values.yaml"
}

# deliver_part NAME SCRIPT DIRECTORY: one part delivered as afk's helm
# target delivers it (AFK-13415, deploy/delivery.sh): the script in diff
# mode, of which only the `### afk-` lines are printed, since a --lookup
# render holds Secrets; then applied with the removals that diff named;
# then its check, where the diff declared one.
deliver_part() {
  local name=$1 script=$2 dir=$3 diff="$STATE/diff.out" removes
  export AFK_DELIVERY_ID="copy@${AFK_COPY_SHA:0:12}"
  step "$name: the change set"
  AFK_DELIVERY_MODE=diff "$script" "$dir" > "$diff"
  grep '^### afk-' "$diff" | cut -c1-300 || echo "(no ### afk- line)"
  removes=$(sed -n 's/^### afk-remove \([^ ]*\) \([^ ]*\) .*/\1 \2/p' "$diff")
  step "$name: applied"
  AFK_DELIVERY_MODE=apply AFK_DELIVERY_REMOVES="$removes" "$script" "$dir"
  if grep -qx '### afk-check' "$diff"; then
    step "$name: its check"
    AFK_DELIVERY_MODE=check "$script" "$dir"
  fi
  rm -f "$diff"
  echo "✓ $name delivered"
}

# The chart the cell's release runs, and its state: afk-cell-<version> deployed.
cell_release() { h history afk-cell --namespace afk-cell-copy --max 1 --output json | python3 -I -c 'import json,sys; r=json.load(sys.stdin)[-1]; print(r["chart"], r["status"])'; }

if [ "$AFK_COPY_PHASE" = deliver ]; then
  # This commit into a copy installed at another (AFK-13415), in the order a
  # release goes out: the cluster base, the hub, the cell agent's own
  # upgrade to the chart the new hub names, then the cell's fence, which a
  # fence delivery runs only once the agent has upgraded (AFK-2015).
  hub_values
  WAS=$(cell_release)
  deliver_part "The cluster base" "$ROOT/deploy/cluster-base/install.sh" "$COPY/hub"
  deliver_part "The hub" "$ROOT/deploy/hub/install.sh" "$COPY/hub"
  rollout afk deployment/afk-hub 15m
  VERSION=$(image chart version)
  step "The cell agent's own upgrade"
  echo "the cell's release read '$WAS'; the hub names afk-cell $VERSION"
  for _ in $(seq 1 "${AFK_COPY_UPGRADE_READS:-120}"); do
    [ "$(cell_release)" = "afk-cell-$VERSION deployed" ] && break
    sleep "${AFK_COPY_UPGRADE_SLEEP:-10}"
  done
  NOW=$(cell_release)
  if [ "$NOW" != "afk-cell-$VERSION deployed" ]; then
    echo "✗ the cell's release reads '$NOW', not afk-cell-$VERSION deployed: its agent hasn't upgraded itself. Its last lines:"
    k -n afk-cell-copy logs deploy/afk-cell-agent -c agent --tail=40 2>&1 | quiet
    exit 1
  fi
  echo "✓ the cell's release reads '$NOW', which its agent upgraded itself to"
  cell_values
  deliver_part "The cell's fence" "$ROOT/deploy/cell/install.sh" "$COPY/cells/copy"
  echo "✓ afk at ${AFK_COPY_SHA:0:12} is delivered into the copy"
  exit 0
fi

if [ "$AFK_COPY_PHASE" = cell ]; then
  # A rejoin after an installation's move (AFK-10931): the imported hub knows
  # only the exported copy's cell, so this cell's identity is no cell's
  # joined to it. As docs/INSTALL.md's *Moving an installation* has an Admin
  # do: the cell's release uninstalled and its identity deleted, so the join
  # is a first install's, with a fresh token. Zot's disk (zot-data) is kept.
  step "The cell's old join undone"
  if h status afk-cell --namespace afk-cell-copy >/dev/null 2>&1; then
    h uninstall afk-cell --namespace afk-cell-copy --wait --timeout 10m >/dev/null
  fi
  k -n afk-cell-copy delete secret afk-cell-identity --ignore-not-found >/dev/null
  # The chart the live hub names, as a fence delivery reads it.
  VERSION=$(k -n afk get deploy afk-hub -o jsonpath='{.spec.template.spec.containers[?(@.name=="afk")].env[?(@.name=="AFK_CELL_CHART_VERSION")].value}')
  [ -n "$VERSION" ] || { echo "✗ the hub names no cell chart (AFK_CELL_CHART_VERSION on deploy/afk-hub)"; exit 1; }
  echo "✓ afk-cell uninstalled and afk-cell-identity deleted; the hub names afk-cell $VERSION"
  join_cell "$VERSION"
  echo "✓ the copy's cell is joined to its hub again"
  exit 0
fi

if [ "$AFK_COPY_PHASE" = base ]; then
  step "The copy's CA"
  for ns in cert-manager afk dex afk-cell-copy afk-terraform openbao; do
    k create namespace "$ns" --dry-run=client -o yaml | k apply -f - >/dev/null
  done
  # Made on afk's side (full-copies.ts's COPY_CA_CNF, as up.sh's ca_cnf: it
  # may sign names under afk.localhost alone), since this image has no
  # openssl, and handed in beside the run's kubeconfig. Made once.
  if ! k -n cert-manager get secret afk-local-ca >/dev/null 2>&1; then
    k -n cert-manager create secret tls afk-local-ca --cert="$CREDENTIAL/ca.crt" --key="$CREDENTIAL/ca.key" >/dev/null
  fi
  k -n cert-manager get secret afk-local-ca -o jsonpath='{.data.tls\.crt}' | base64 -d > "$STATE/ca.crt"
  for ns in afk dex afk-cell-copy; do
    k -n "$ns" create configmap afk-local-ca --from-file=ca.crt="$STATE/ca.crt" --dry-run=client -o yaml | k apply -f - >/dev/null
  done
  if ! k -n openbao get secret openbao-seal >/dev/null 2>&1; then
    python3 -I -c 'import secrets; print(secrets.token_hex(32), end="")' | k -n openbao create secret generic openbao-seal --from-file=key=/dev/stdin >/dev/null
  fi
  echo "✓ the copy's CA, and OpenBao's seal key"

  step "The nodes' names for the Zots, and the copy's DNS"
  # Each node pulls the hub's and the cell's images from their Zots by name,
  # as up.sh puts the names in kind's node: their ClusterIPs in the node's
  # hosts, and the copy's CA in its trust, by a DaemonSet that writes them
  # on the node's own filesystem and restarts containerd once.
  k -n kube-system create configmap afk-copy-node --from-file=ca.crt="$STATE/ca.crt" \
    --from-literal=hosts="$HUB_ZOT_IP zot.afk.localhost
$CELL_ZOT_IP zot.copy.afk.localhost" --dry-run=client -o yaml | k apply -f - >/dev/null
  k apply -f "$COPY/node.yaml" >/dev/null
  rollout kube-system daemonset/afk-copy-node 10m
  # The cluster's own DNS: each afk.localhost name to what answers it in the
  # cluster, as up.sh rewrites kind's CoreDNS; on AKS by coredns-custom. The
  # cell's environments, under env.afk.localhost, go to their own Gateway's
  # Service (AFK-13741), a rule ahead of the door's, since CoreDNS takes the
  # first rewrite that matches.
  k apply -f - >/dev/null <<'YAML'
apiVersion: v1
kind: ConfigMap
metadata: { name: coredns-custom, namespace: kube-system }
data:
  afk.override: |
    rewrite name exact zot.afk.localhost zot.afk.svc.cluster.local
    rewrite name exact zot.copy.afk.localhost zot.afk-cell-copy.svc.cluster.local
    rewrite name exact dex.afk.localhost dex.dex.svc.cluster.local
    rewrite name regex ^(.+\.)?env\.afk\.localhost\.$ afk-environments.envoy-gateway-system.svc.cluster.local answer auto
    rewrite name regex ^(.+\.)?afk\.localhost\.$ afk-door.envoy-gateway-system.svc.cluster.local answer auto
YAML
  k -n kube-system rollout restart deployment/coredns >/dev/null
  rollout kube-system deployment/coredns 5m
  echo "✓ zot.afk.localhost and zot.copy.afk.localhost on every node, afk.localhost in the cluster's DNS"

  step "The cluster base"
  "$ROOT/deploy/cluster-base/install.sh" "$COPY/hub"

  step "Sign-in: Dex"
  # Its user's password is the one afk's server minted for this copy and
  # hands its holder as the board's sign-in, read from the run's credential.
  DEX_PASSWORD=()
  [ ! -s "$CREDENTIAL/dex-password" ] || DEX_PASSWORD=(--set-file "password=$CREDENTIAL/dex-password")
  h upgrade --install dex "$ROOT/deploy/local/dex" --namespace dex --set storageClass=managed-csi ${DEX_PASSWORD[@]+"${DEX_PASSWORD[@]}"} --wait --timeout 5m >/dev/null
  echo "✓ Dex at https://dex.afk.localhost:5556/dex"
fi

hub_values

step "The hub"
"$ROOT/deploy/hub/install.sh" "$COPY/hub"
rollout afk deployment/zot 10m
if [ "$AFK_COPY_PHASE" = base ]; then
  echo "✓ the hub's Zot answers: afk copies the commit's images into it next"
  exit 0
fi
rollout afk deployment/afk-hub 15m
echo "✓ afk-hub"

step "OpenBao"
if ! k -n openbao get configmap afk-copy-openbao >/dev/null 2>&1; then
  k -n openbao wait --for=jsonpath='{.status.phase}'=Running pod/openbao-0 --timeout=300s >/dev/null
  # The recovery keys are the copy's, kept here for cells.py and gone with the Job.
  (umask 077; python3 -I "$ROOT/deploy/hub/openbao/init.py" --context "$CTX" > "$STATE/openbao-init.txt")
  awk 'n < 2 && sub(/^  [0-9]\. /, "") { n++; print }' "$STATE/openbao-init.txt" | python3 -I "$ROOT/deploy/hub/openbao/cells.py" --context "$CTX" > /dev/null
  # Handed back to afk for an installation's move (AFK-10068), sealed to the
  # key afk made for this run alone, so only afk's server reads them: printed
  # as the run's last line, where afk reads its log's tail.
  if [ -n "${AFK_COPY_SEAL:-}" ]; then
    awk 'sub(/^  [0-9]\. /, "")' "$STATE/openbao-init.txt" | python3 -I "$COPY/seal.py" "$AFK_COPY_SEAL" > "$STATE/recovery.sealed"
  fi
  rm -f "$STATE/openbao-init.txt"
  k -n openbao create configmap afk-copy-openbao --from-literal=set-up=true >/dev/null
fi
echo "✓ OpenBao initialised and set up for cells"

join_cell "$(image chart version)"
echo "✓ the copy is up"
[ ! -s "$STATE/recovery.sealed" ] || echo "AFK-RECOVERY: $(cat "$STATE/recovery.sealed")"
