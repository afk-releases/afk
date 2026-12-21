#!/usr/bin/env bash
#
# A cell (AFK-811): the afk-cell chart as two releases in namespace
# `afk-cell-<name>`, which this makes and labels with the cell, from a cell
# directory's cell.env and values file.
#
#   deploy/cell/install.sh <cell directory> [join token]
#
# The directory is an installation's (AFK-1049), such as cells/<cell>/ in an
# AFK's own repo: examples/azure/cells/example is the shape. A bare name
# means cells/<name>, which is how a fence target names it, since a target's
# arguments hold no path.
#
# A cell's first install is a person's, or a session's from a landed commit:
# both releases, at the chart this commit packages, joining the cell to its
# hub with a join token from the hub's Settings › Cells › Add a cell…, or,
# where none is given, one minted in the hub's own server pod
# (seed/cell-join-token.mjs), which needs the hub's cluster, and which
# stores cell.env's CELL_WILDCARD_DOMAIN, where set, on the new cell's record
# as Add a cell's Wildcard domain field does, so a hub chart entry naming that
# domain alone hands the cell its wildcard (AFK-7716). The token goes
# to Helm in a values file of mode 600, never on a command line, and the
# agent deletes it once spent. After that the cell upgrades itself to the
# chart its hub names.
#
# Its fence (release afk-cell-fence: the chart's cluster-scoped objects,
# which a self-upgrade never reaches) and its values then change only by
# delivery (AFK-1174, AFK-2015): the installation's fence target runs this
# script at the delivered commit, first with AFK_DELIVERY_MODE=diff for the
# change set, then to apply it (../delivery.sh). In a delivery it installs
# both releases from the cell's values file, at the chart the live hub names
# (AFK_CELL_CHART_VERSION and _DIGEST on its Deployment afk-hub), pulled from
# the hub's Zot and checked against that digest: the fence, then the cell
# itself with --reset-values, so the file is the whole of what the cell's
# release is given. It refuses while the cell runs another chart, since its
# agent is then upgrading that release itself, unless that agent can't
# start, or runs but takes no orders from its hub, when it puts back the
# chart the hub names (AFK-4679, AFK-6062); the agent's
# later upgrades reuse the values a delivery gave, so where the release's
# last deployed revision holds others the change set says so, and the
# delivery installs it even where nothing renders differently (AFK-7602). It restarts the agent so
# it asks again for what the old fence refused, and the change set says so,
# with what pauses while it does (AFK-3657). Run directly against a cell its target has
# evaluated, it refuses. Its check mode, which the delivery's verify step
# runs, is check.sh's `routes` (AFK-2495), its `workloads` (AFK-6291) and then its `zot` (AFK-6837). A cell its installation marks
# retired is removed instead (AFK-4994, below).
# Before it installs or renders the fence, in every mode, the deliverer reads
# every object the state role would hand out in the namespaces the values
# name in sessionsKube.stateReads, and the gateway role in gatewayReads
# (AFK-10911), and refuses where one carries a literal
# credential (state-read.py, AFK-8750); check mode reads them as bound.
# Both releases take the release key from the hub's release.json (`key`,
# which Install now writes once a release is signed), so the cell's default,
# releaseVerify `auto`, checks afk's release signatures at admission once
# afk's releases are signed, and never before (AFK-3764).
# Nothing here reads a Secret itself, but in a delivery's diff mode the
# releases render against the cluster (--lookup), so what it prints on
# stdout then carries the Secrets the charts keep: afk reads that stream,
# never a person.
set -euo pipefail

CELL="${1:?usage: $0 <cell directory> [join token]}"
case "$CELL" in */*) ;; *) [ -d "$CELL" ] || CELL="cells/$CELL" ;; esac
CELL="$(cd "$CELL" && pwd)"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$CELL/cell.env"
NS="afk-cell-$CELL_NAME"
k() { kubectl --context "$CELL_KUBE_CONTEXT" "$@"; }
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT

h() { helm --kube-context "$CELL_KUBE_CONTEXT" "$@"; }

# Waits up to 30 s for a Zot behind port-forward <pid> on <port> to answer,
# and stops as soon as that forward has exited (AFK-7116). It waits for Zot
# itself, never for the hub's gate in front of it, which answers 502 until
# Zot listens behind it (AFK-8537): only a status from 100 to 499 is Zot's,
# a 401 behind htpasswd included, and curl's 000 is nothing answering. It
# looks 30 times, a second apart unless AFK_CELL_FORWARD_POLL sets another
# interval, as a test does (AFK-11633).
answered() {
  case "$(curl -sk -o /dev/null -w '%{http_code}' "https://127.0.0.1:$1/v2/" || true)" in [1-4][0-9][0-9]) return 0 ;; esac
  return 1
}
forwarded() {
  for _ in $(seq 1 30); do
    answered "$2" && return 0
    kill -0 "$1" 2>/dev/null || { echo "no port-forward to $3: kubectl port-forward exited before it answered" >&2; return 1; }
    sleep "${AFK_CELL_FORWARD_POLL:-1}"
  done
  answered "$2" && return 0
  echo "no port-forward to $3: it didn't answer in 30 s" >&2; return 1
}

# The release key (AFK-3764, AFK-6787): whether the cell checks afk's
# release signatures is live-release-key.mts's to decide, from the hub's
# release.json beside the cell's directory (cell.env's HUB) and, in a
# delivery, the runner the live hub names and its Zot's URL. It writes the
# key where it goes in and prints why; where it can't answer, the run stops.
KEY=()
release_key() {
  # No release.json, no key: a full copy's hub has none (AFK-3161), and its
  # install image has no node.
  [ -f "$CELL/${HUB:-../../hub}/release.json" ] || return 0
  node --disable-warning=ExperimentalWarning "$DIR/live-release-key.mts" \
    "$CELL/${HUB:-../../hub}/release.json" "$WORK/release-key.pem" "$@" || exit 2
  [ ! -s "$WORK/release-key.pem" ] || KEY=(--set-file "releaseVerify.key=$WORK/release-key.pem")
}
# agent_cant_start NAMESPACE MARK: why the cell's agent can't start, or
# can't take its hub's orders, or nothing where it is running or may yet
# (AFK-4679, AFK-6062). MARK is the agent's ConfigMap afk-cell-agent-orders.
agent_cant_start() {
  local ns=$1
  python3 -I - 10 3 30 \
    "$(k -n "$ns" get deploy afk-cell-agent -o json 2>/dev/null || echo '{}')" \
    "$(k -n "$ns" get pod -l app=afk-cell-agent -o json 2>/dev/null || echo '{}')" "$2" <<'PY'
import json, sys
from datetime import datetime, timezone
minutes, restarts, unheard = float(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3])
deploy, pods = json.loads(sys.argv[4]), json.loads(sys.argv[5]).get("items", [])
mark = json.loads(sys.argv[6]).get("data") or {}
now = datetime.now(timezone.utc)
def age(ts):
    return (now - datetime.fromisoformat(ts.replace("Z", "+00:00"))).total_seconds() / 60 if ts else 0
def ready(p):
    return any(c.get("type") == "Ready" and c.get("status") == "True" for c in p.get("status", {}).get("conditions", []))
# Ready or not, an agent whose last round that took its hub's orders is
# older than the hub's ordinary outages: it takes no chart the hub names.
if mark.get("at") and age(mark["at"]) >= unheard:
    print(f"its last round that took its hub's orders was {int(age(mark['at']))} minutes ago, at chart {mark.get('chart', '?')}"); sys.exit(0)
pods = [p for p in pods if not p.get("metadata", {}).get("deletionTimestamp")]
if any(ready(p) for p in pods):
    # Caught Ready between a crash loop's backoffs.
    for p in filter(ready, pods):
        for c in p.get("status", {}).get("containerStatuses", []):
            ended = ((c.get("lastState") or {}).get("terminated") or {}).get("finishedAt")
            if c.get("restartCount", 0) >= restarts and ended and age(ended) < minutes:
                print(f"pod {p['metadata'].get('name', '')} is Ready but has restarted {c['restartCount']} times, last ending {int(age(ended))} minutes ago"); sys.exit(0)
    sys.exit(0)
for p in pods:
    st = p.get("status", {})
    counts = [c.get("restartCount", 0) for c in st.get("initContainerStatuses", []) + st.get("containerStatuses", [])]
    name = p.get("metadata", {}).get("name", "")
    if max(counts, default=0) >= restarts:
        print(f"pod {name} has restarted {max(counts)} times and isn't Ready"); sys.exit(0)
    made = age(p.get("metadata", {}).get("creationTimestamp"))
    if made >= minutes:
        print(f"pod {name} was made {int(made)} minutes ago and isn't Ready"); sys.exit(0)
if not pods and deploy:
    for c in deploy.get("status", {}).get("conditions", []):
        failing = (c.get("type") == "ReplicaFailure" and c.get("status") == "True") \
            or (c.get("type") == "Progressing" and c.get("status") == "False")
        since = age(c.get("lastTransitionTime"))
        if failing and since >= minutes:
            print(f"no pod: {c.get('reason')} for {int(since)} minutes ({c.get('message', '')})"); sys.exit(0)
PY
}
# state_read TGZ|-: the cells' deliverer reads, before the fence binds the
# state role in the namespaces the cell's values name in stateReads, and the
# gateway role in those of gatewayReads (AFK-10911), every
# object those roles hand out, for a credential carried as a literal value
# (AFK-8750, state-read.py), and stops the run on one. TGZ is the chart
# whose fence is to be installed, which renders the role; `-` reads the
# role as it is bound now, as check mode does.
state_read() {
  # Only the cell's values file names stateReads or gatewayReads (the
  # chart's default is none), so a cell whose file never says either has
  # nothing to read.
  grep -qsE 'stateReads|gatewayReads' "$CELL/$CELL_VALUES" || return 0
  # The cell's values as Helm reads them, through a throwaway chart, as
  # delivery.sh's reused does.
  mkdir -p "$WORK/state-values/templates"
  printf 'apiVersion: v2\nname: values\nversion: 0.0.0\n' > "$WORK/state-values/Chart.yaml"
  printf '{{ .Values | toJson }}\n' > "$WORK/state-values/templates/values.json"
  h template state-values "$WORK/state-values" -f "$CELL/$CELL_VALUES" > "$WORK/state-values.json"
  [ -n "$(python3 -I "$DIR/state-read.py" names "$WORK/state-values.json")" ] || return 0
  if [ "$1" = - ]; then
    k get clusterrole afk-sessions-kube-state -o json > "$WORK/state-role.json"
    k get clusterrole afk-sessions-kube-gateway --ignore-not-found -o json >> "$WORK/state-role.json"
  else
    h template afk-cell-fence "$1" --namespace "$NS" -f "$CELL/$CELL_VALUES" --set part=fence \
      --show-only templates/sessions-kube.yaml \
      | k create --dry-run=client --validate=false -o json -f - > "$WORK/state-role.json"
  fi
  python3 -I "$DIR/state-read.py" "$CELL_KUBE_CONTEXT" "$WORK/state-values.json" "$WORK/state-role.json"
}
# shellcheck source=../delivery.sh
. "$DIR/../delivery.sh"

# A retired cell (AFK-4994): cell.env's CELL_RETIRED=true, for a cell that
# shares its hub's cluster, removes the cell instead of installing it, only
# by a delivery of its fence target. Diff mode names each removal (`remove`):
# the afk-cell release, the cell's client namespaces with their claims, the
# afk-cell-fence release with the cluster-scoped objects it holds, then the
# cell's own namespace with its claims and whatever else carries the cell's
# label, in the order apply deletes them, so no agent runs once its fence is
# gone. What goes is picked by the cell's label, and for a cluster-scoped
# object but a namespace the afk-cell-<cell>- prefix too; anything else
# carrying the label, a namespace the fence keeps from cells, or a release
# holding something past the cell refuses the whole run (retire.py). Once
# all of it is gone, diff names nothing, and check mode proves nothing
# carries the label, neither release exists and no volume names one of the
# claims the delivery removed.
if [ -n "${CELL_RETIRED:-}" ]; then
  [ "$CELL_RETIRED" = true ] || { echo "cell.env: CELL_RETIRED is true or unset, not $CELL_RETIRED" >&2; exit 2; }
  if applying && [ -z "${AFK_DELIVERY_ID:-}" ]; then
    echo "Refused: a cell retires only by a delivery of its fence target (AFK-4994)." >&2
    exit 4
  fi
  # Every object carrying the cell's label, wherever it is, by kind,
  # namespace and name alone, so no Secret's data is read.
  k api-resources --verbs=list,delete -o name | grep -vxE 'events|events\.events\.k8s\.io' | paste -sd, - > "$WORK/kinds"
  k get "$(cat "$WORK/kinds")" --all-namespaces -l "afk.dev-squad.com/cell=$CELL_NAME" \
    -o jsonpath='{range .items[*]}{.kind}{"\t"}{.metadata.namespace}{"\t"}{.metadata.name}{"\n"}{end}' > "$WORK/labelled.tsv"
  if checking; then
    # Every state helm 4 lists, which has no --all (AFK-6596).
    h list --namespace "$NS" --deployed --failed --pending --superseded --uninstalled --uninstalling --output json > "$WORK/releases.json"
    k get pv -o json > "$WORK/volumes.json"
    python3 -I "$DIR/retire.py" check "$CELL_NAME" "$NS" "$WORK"
    exit 0
  fi
  refuse_direct "$NS"
  k get namespaces -o json > "$WORK/namespaces.json"
  k get pvc --all-namespaces -o json > "$WORK/claims.json"
  k api-resources --namespaced=false --no-headers > "$WORK/cluster-kinds.txt"
  for r in afk-cell afk-cell-fence; do
    if h status "$r" --namespace "$NS" >/dev/null 2>&1; then
      h get manifest "$r" --namespace "$NS" > "$WORK/release-$r.yaml"
    fi
  done
  PLAN=$(python3 -I "$DIR/retire.py" plan "$CELL_NAME" "$NS" "$WORK" "$DIR/chart")
  echo "the cell's retirement: ${PLAN:+$(wc -l <<< "$PLAN") removal(s)}${PLAN:-nothing left to remove}"
  while read -r ns what why; do
    [ -n "$ns" ] || continue
    remove "$ns" "$what" "$why"
  done <<< "$PLAN"
  declare_check
  applying || exit 0
  # A deleted claim's volume goes after it: a Released one under Retain is a billed disk.
  for _ in $(seq 1 60); do
    k get pv -o json > "$WORK/volumes.json"
    [ -z "$(python3 -I "$DIR/retire.py" volumes "$CELL_NAME" "$NS" "$WORK")" ] && break
    sleep 10
  done
  LEFT=$(python3 -I "$DIR/retire.py" volumes "$CELL_NAME" "$NS" "$WORK")
  [ -z "$LEFT" ] || { echo "the cell's claims' volumes are still there: $LEFT" >&2; exit 1; }
  echo "✓ cell $CELL_NAME retired"
  exit 0
fi

# A delivery's verify step, once nothing is left to change (AFK-2495): a
# session's pod, tried from inside, is refused all but its own routes, a
# workload's is refused every node's own ports (AFK-6291), and each client's
# reader reads only its own products/ on the cell's Zot (AFK-6837).
if checking; then state_read -; "$DIR/check.sh" "$CELL" routes; "$DIR/check.sh" "$CELL" workloads; exec "$DIR/check.sh" "$CELL" zot; fi

# The fence and the values, by delivery (AFK-1174, AFK-2015).
if ! applying || [ -n "${AFK_DELIVERY_ID:-}" ]; then
  k get namespace "$NS" >/dev/null 2>&1 \
    || { echo "$NS doesn't exist: a cell's first install is direct, not a delivery" >&2; exit 2; }
  refuse_direct "$NS"
  # The take-down (AFK-2146): cell.env's CELL_DOWN, 1 then 2, each landed and
  # delivered in turn, at this commit's own chart, since the cell's agent is
  # going. At 1 both releases drop all but the claim the chart keeps, which
  # it renders without keep; at 2 they render nothing, so the claims go, and
  # their volumes with them. The apply ends once they are gone. Neither
  # release holds what the cell's agent made itself (AFK-6717): the Sandboxes,
  # warm pools and their disks' claims in the cell's sessions namespaces, and
  # each client's fenced BuildKit and its claim in the cell's own. Each step
  # names those as removals, step 2 again for whatever the agent made after
  # step 1's change set was read, and its apply waits for their volumes to
  # go: the fenced BuildKit before the cell's release, whose policy is the
  # only limit on its egress (AFK-6763), and the rest once the fence is down.
  if [ -n "${CELL_DOWN:-}" ]; then
    case "$CELL_DOWN" in 1|2) ;; *) echo "cell.env: CELL_DOWN is 1 or 2, not $CELL_DOWN" >&2; exit 2 ;; esac
    # A cell on its own EKS cluster alone: never one that shares a hub's.
    grep -qE '^cloud: *aws *$' "$CELL/$CELL_VALUES" \
      || { echo "cell.env: CELL_DOWN is for a cell whose values say cloud: aws (AFK-2146)" >&2; exit 2; }
    read -r VERSION DIGEST < <("$DIR/package.sh")
    TGZ="$DIR/dist/afk-cell-$VERSION.tgz"
    echo "the cell's take-down, step $CELL_DOWN, at afk-cell $VERSION ($DIGEST), this commit's"
    k get namespaces -o json > "$WORK/namespaces.json"
    KINDS=$(k api-resources --verbs=list,delete -o name \
      | grep -xE 'sandboxes\.agents\.x-k8s\.io|sandbox(claims|templates|warmpools)\.extensions\.agents\.x-k8s\.io' | paste -sd, - || true)
    k get "${KINDS:+$KINDS,}deployments.apps,services,networkpolicies.networking.k8s.io,persistentvolumeclaims" \
      --all-namespaces -o json > "$WORK/down-objects.json"
    MADE=$(python3 -I "$DIR/retire.py" down "$CELL_NAME" "$NS" "$WORK")
    echo "what the cell's agent made: $(grep -c . <<< "$MADE" || true) removal(s)"
    # The fenced BuildKit first, and its pods gone, while the cell's release
    # still holds the policy that fences its egress (AFK-6763). One the agent
    # makes again before it goes is still fenced, since down 1 keeps that
    # policy, and step 2 removes it here before its release drops it.
    while read -r ns what why; do
      [ "$ns" = "$NS" ] || continue
      remove "$ns" "$what" "$why"
    done <<< "$MADE"
    if applying && [ -n "$(k -n "$NS" get pod -l app=buildkit-fenced -o name)" ]; then
      k -n "$NS" wait --for=delete pod -l app=buildkit-fenced --timeout=600s
    fi
    # The cell next, and its agent's and BuildKit's pods gone, before the
    # fence that holds the agent's writes: the agent never runs unfenced.
    release afk-cell "$NS" "$TGZ" --version "$VERSION" --reset-values \
      -f "$CELL/$CELL_VALUES" --set part=cell --set "chart.version=$VERSION" --set "down=$CELL_DOWN" --server-side=false
    if applying; then
      for app in afk-cell-agent buildkit; do
        [ -z "$(k -n "$NS" get pod -l "app=$app" -o name)" ] || k -n "$NS" wait --for=delete pod -l "app=$app" --timeout=600s
      done
    fi
    release afk-cell-fence "$NS" "$TGZ" --version "$VERSION" \
      -f "$CELL/$CELL_VALUES" --set part=fence --set "down=$CELL_DOWN" --server-side=false
    while read -r ns what why; do
      [ -n "$ns" ] && [ "$ns" != "$NS" ] || continue
      remove "$ns" "$what" "$why"
    done <<< "$MADE"
    applying || exit 0
    for _ in $(seq 1 60); do
      k get pv -o json > "$WORK/volumes.json"
      [ -z "$(python3 -I "$DIR/retire.py" volumes "$CELL_NAME" "$NS" "$WORK")" ] && break
      sleep 10
    done
    LEFT=$(python3 -I "$DIR/retire.py" volumes "$CELL_NAME" "$NS" "$WORK")
    [ -z "$LEFT" ] || { echo "the agent's claims' volumes are still there: $LEFT" >&2; exit 1; }
    if [ "$CELL_DOWN" = 2 ]; then
      [ -z "$(k -n "$NS" get pvc -o name)" ] || k -n "$NS" wait --for=delete pvc --all --timeout=600s
      for _ in $(seq 1 60); do
        [ -z "$(k get pv -o jsonpath="{range .items[?(@.spec.claimRef.namespace==\"$NS\")]}{.metadata.name}{\"\\n\"}{end}")" ] && break
        sleep 10
      done
      [ -z "$(k get pv -o jsonpath="{range .items[?(@.spec.claimRef.namespace==\"$NS\")]}{.metadata.name}{\"\\n\"}{end}")" ] \
        || { echo "a volume of $NS's claims is still there" >&2; exit 1; }
    fi
    echo "✓ cell $CELL_NAME's take-down, step $CELL_DOWN"
    exit 0
  fi
  hk() { kubectl --context "$HUB_KUBE_CONTEXT" "$@"; }
  env_of() { hk -n afk get deploy afk-hub -o jsonpath="{.spec.template.spec.containers[?(@.name==\"afk\")].env[?(@.name==\"$1\")].value}"; }
  VERSION=$(env_of AFK_CELL_CHART_VERSION); DIGEST=$(env_of AFK_CELL_CHART_DIGEST)
  [ -n "$VERSION" ] && [ -n "$DIGEST" ] || { echo "the hub on $HUB_KUBE_CONTEXT names no afk-cell chart" >&2; exit 2; }
  # The hub's Zot, as publish.sh reaches it: its push side is never routed.
  PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  # kubectl itself, not hk: a function run in the background makes $! its
  # subshell, and killing that leaves the forward running.
  kubectl --context "$HUB_KUBE_CONTEXT" -n afk port-forward svc/zot "$PORT:443" >/dev/null 2>&1 3>&- & PF=$!
  trap 'kill $PF 2>/dev/null || true; rm -rf "$WORK"' EXIT
  forwarded "$PF" "$PORT" "the hub's Zot on $HUB_KUBE_CONTEXT" || exit 2
  release_key "$(env_of AFK_CELL_RUNNER_IMAGE)" "https://127.0.0.1:$PORT"
  helm pull "oci://127.0.0.1:$PORT/afk/charts/afk-cell" --version "$VERSION" --destination "$WORK" --insecure-skip-tls-verify >/dev/null 2>&1 \
    || { echo "afk/charts/afk-cell:$VERSION isn't in the hub's Zot" >&2; exit 2; }
  kill $PF 2>/dev/null || true
  TGZ="$WORK/afk-cell-$VERSION.tgz"
  GOT="sha256:$(shasum -a 256 "$TGZ" | cut -d' ' -f1)"
  [ "$GOT" = "$DIGEST" ] || { echo "the chart pulled is $GOT, not the $DIGEST the hub names: not installed" >&2; exit 2; }
  # The agent's own image, where the chart names one (AFK-4677): the cell's
  # Zot syncs afk/** through the agent, so an agent that can't start can't
  # get it either, and the pod this installs would never pull. Where the
  # cell's Zot lacks any part of it (or its signature, where the release is
  # signed), this refuses and names it, never reading the Zot's builder
  # Secret to push it in (AFK-7070): a person copies it by hand, as
  # "Self-upgrade, images, deliveries and a lander's check" in afk's
  # documents says.
  AGENT_IMAGE=$(h show values "$TGZ" | python3 -I -c 'import re,sys; m=re.search(r"^agentImage:[ \t]*[\x22\x27]?([^\s\x22\x27#]*)", sys.stdin.read(), re.M); print(m.group(1) if m else "")')
  # The read goes through a port-forward from the API server to Zot's node,
  # which breaks while Zot restarts, as after an apply that rolls it, and
  # while the API server can't reach the node (AFK-9976). zot_read is one
  # read on a fresh forward: 0 where the image is held, 1 where a part of
  # it is missing (HELD names it), 2 where the forward or the read failed,
  # and 3 where kubectl refused the forward outright, Forbidden or no such
  # Service; ZOT_SAID has kubectl's own line or the read's. zot_held
  # reads until one answers. In diff mode, which afk's promotion sweep
  # awaits, it reads once, leaving a retry to afk's backoff. In apply mode
  # it starts a fresh forward after 15 s, doubling to a minute, until 15
  # minutes from the first failure. The schedule is in seconds, which may
  # be fractions where a test sets it (AFK-11633), so its sums are awk's
  # and its clock is python3's monotonic one.
  if [ -n "$AGENT_IMAGE" ]; then
    CELL_ZOT="the cell's Zot on $CELL_KUBE_CONTEXT" CPF=""
    trap 'kill $CPF 2>/dev/null || true; rm -rf "$WORK"' EXIT
    zot_read() {
      local port rc=0 line
      port=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
      kubectl --context "$CELL_KUBE_CONTEXT" -n "$NS" port-forward svc/zot "$port:443" >/dev/null 2>"$WORK/cell-forward.log" 3>&- & CPF=$!
      if ! ZOT_SAID=$(forwarded "$CPF" "$port" "$CELL_ZOT" 2>&1); then
        kill "$CPF" 2>/dev/null || true
        line=$(grep -v '^Forwarding from\|^Handling connection' "$WORK/cell-forward.log" | tail -n 1 || true)
        [ -z "$line" ] || ZOT_SAID="$ZOT_SAID: $line"
        case "$line" in *"(Forbidden)"*|*"(NotFound)"*) return 3 ;; esac
        return 2
      fi
      HELD=$(python3 -I "$DIR/agent-image-held.py" "https://127.0.0.1:$port" "$AGENT_IMAGE" ${KEY[@]+signed}) || rc=$?
      kill "$CPF" 2>/dev/null || true
      [ "$rc" = 2 ] && ZOT_SAID=$HELD
      [ "$rc" -le 2 ] || { ZOT_SAID=$HELD; rc=2; }
      return "$rc"
    }
    clock() { python3 -I -c 'import time; print(time.monotonic())'; }
    zot_held() {
      local rc wait=${AFK_CELL_ZOT_WAIT:-15} first=""
      while :; do
        rc=0; zot_read || rc=$?
        [ "$rc" = 2 ] || return "$rc"
        applying || return 2
        first=${first:-$(clock)}
        awk -v now="$(clock)" -v first="$first" -v wait="$wait" -v bound="${AFK_CELL_ZOT_BOUND:-900}" 'BEGIN { exit !(now - first + wait <= bound) }' || return 2
        echo "$ZOT_SAID: reading again on a fresh port-forward in $wait s"
        sleep "$wait"
        wait=$(awk -v wait="$wait" -v cap="${AFK_CELL_ZOT_WAIT_CAP:-60}" 'BEGIN { wait *= 2; print (wait > cap ? cap : wait) }')
      done
    }
    UNREACHED="$CELL_ZOT couldn't be reached: it may be restarting, as after an apply that rolls it, or the API server may not reach its node"
    rc=0; zot_held || rc=$?
    case "$rc" in
      0) ;;
      1) echo "afk-cell $VERSION runs the agent from $AGENT_IMAGE, and $HELD: not installed. Copy it into the cell's Zot by hand, as \"The agent's image, copied by hand\" in afk's document \"Self-upgrade, images, deliveries and a lander's check\" says (AFK-4677)" >&2; exit 2 ;;
      3) echo "$ZOT_SAID: not installed" >&2; exit 2 ;;
      *) echo "$UNREACHED ($ZOT_SAID): not installed" >&2; exit 2 ;;
    esac
    echo "the cell's Zot holds $AGENT_IMAGE, which afk-cell $VERSION runs the agent from"
  fi
  # The cell's own release is its agent's to upgrade to the chart the hub
  # names: until it has, a delivery would race it (AFK-2015).
  # Its newest revision's description too, which says why an upgrade
  # failed (AFK-7565), on one line.
  HISTORY=$(h history afk-cell --namespace "$NS" --max 1 --output json \
    | python3 -I -c 'import json,sys; r=json.load(sys.stdin)[-1]; print(r["chart"], r["status"] + "\t" + " ".join(str(r.get("description") or "").split())[:500])')
  LIVE=${HISTORY%%$'\t'*} SAID=${HISTORY#*$'\t'}
  # Unless the agent can't start (AFK-4679): a self-upgrade to a chart whose
  # agent never comes up leaves nothing in the cell to take the next chart,
  # so a delivery puts back the chart the hub names. Can't start is no
  # afk-cell-agent pod Ready, and either a pod that has restarted 3 times
  # (init containers counted) or been made 10 minutes ago, or no pod at all
  # with the Deployment's ReplicaSet failing to make one for 10 minutes. A
  # release Helm is still writing (pending-*) is never taken, nor a fresh
  # pod, so a healthy agent's own upgrade still refuses.
  # An agent that runs Ready but takes no orders is put back too (AFK-6062):
  # where its mark (ConfigMap afk-cell-agent-orders, written at most once a
  # minute after each round that took its hub's orders) is 30 minutes old,
  # longer than the hub's ordinary outages, or where a Ready pod has
  # restarted 3 times and last ended under 10 minutes ago. With no mark,
  # from an agent from before, only the rules above hold. Never to a chart
  # the agent refused as unsigned (AFK-3764), which the mark names.
  # A release that reads failed at the hub's chart, while the agent runs
  # that chart and takes its orders, is installed too (AFK-7565): Helm
  # applies what it can past an object the API server refuses, so the
  # agent's own upgrade wrote its Deployment, and that agent never runs
  # Helm on its own chart again. Only this install records it deployed.
  if [ "$LIVE" != "afk-cell-$VERSION deployed" ]; then
    STUCK="" MENDS=""
    MARK=$(k -n "$NS" get configmap afk-cell-agent-orders -o json 2>/dev/null || echo '{}')
    case "$LIVE" in *" deployed"|*" failed") STUCK=$(agent_cant_start "$NS" "$MARK") ;; esac
    if [ -z "$STUCK" ] && [ "$LIVE" = "afk-cell-$VERSION failed" ]; then
      MENDS=$(python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]).get("data") or {}; print("y" if d.get("at") and d.get("chart") == sys.argv[2] else "")' "$MARK" "$VERSION")
    fi
    if [ -n "$MENDS" ]; then
      echo "the cell's release afk-cell reads '$LIVE' (${SAID:-no description}), and its agent runs afk-cell $VERSION and takes its hub's orders: installing it so the release reads deployed (AFK-7565)"
    else
      [ -n "$STUCK" ] \
        || { echo "the cell's release afk-cell reads '$LIVE' (${SAID:-no description}), not afk-cell-$VERSION deployed: deliver once its agent has upgraded to the chart the hub names" >&2; exit 2; }
      UNSIGNED=$(python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]).get("data") or {}; print(d.get("refusedWhy", "") if d.get("refusedUnsigned") == sys.argv[2] else "")' "$MARK" "$VERSION")
      [ -z "$UNSIGNED" ] \
        || { echo "the cell's agent can't take its hub's orders ($STUCK), but refused afk-cell $VERSION as unsigned ($UNSIGNED): not put back (AFK-3764)" >&2; exit 2; }
      echo "the cell's release afk-cell reads '$LIVE' (${SAID:-no description}) and its agent can't start or takes no orders ($STUCK): putting back afk-cell $VERSION, which the hub names (AFK-4679, AFK-6062)"
    fi
  fi
  echo "the fence and the cell at afk-cell $VERSION, which the hub names ($DIGEST)"
  state_read "$TGZ"
  # The join token is a pre-install hook, so an upgrade needs none. The
  # agent's own upgrades reuse the values of the release's last deployed
  # revision, so the change set names afk-cell wherever those differ from
  # these, even where every object renders as it runs (AFK-7602): one array,
  # so the install and the comparison can't drift.
  GIVEN=(-f "$CELL/$CELL_VALUES" ${KEY[@]+"${KEY[@]}"} --set part=cell --set "chart.version=$VERSION")
  # The cell Zot's disk (AFK-10765): the size the release renders for
  # zot-data, refused below the claim's in every mode, before anything
  # changes. The apply grows it before helm, stopping Zot where the disk
  # grows only detached (cell_zot_grow.py), so helm finds it at the size.
  ZOT_SIZE=$(h template afk-cell "$TGZ" --namespace "$NS" "${GIVEN[@]}" | python3 -I "$DIR/cell_zot_grow.py" rendered)
  [ -z "$ZOT_SIZE" ] || python3 -I "$DIR/cell_zot_grow.py" check "$CELL_KUBE_CONTEXT" "$NS" "$ZOT_SIZE"
  release afk-cell-fence "$NS" "$TGZ" --lookup --version "$VERSION" \
    -f "$CELL/$CELL_VALUES" ${KEY[@]+"${KEY[@]}"} --set part=fence --server-side=false
  if applying && [ -n "$ZOT_SIZE" ]; then python3 -I "$DIR/cell_zot_grow.py" apply "$CELL_KUBE_CONTEXT" "$NS" "$ZOT_SIZE"; fi
  release afk-cell "$NS" "$TGZ" --lookup --version "$VERSION" --reset-values "${GIVEN[@]}" --server-side=false
  reused afk-cell "$NS" "${GIVEN[@]}"
  if [ -n "$ZOT_SIZE" ] && ! applying; then python3 -I "$DIR/cell_zot_grow.py" diff "$CELL_KUBE_CONTEXT" "$NS" "$ZOT_SIZE" >&3; fi
  # One replica, Recreate: until the new pod is ready nothing forwards for
  # the cell and no Sandbox is made or deleted. Where the fence renders the
  # placing webhook (placeByPolicy false), its failurePolicy Fail refuses
  # the clients' new pods as well; where it renders the verifying webhook
  # (AFK-3764), the clients' new pods that name an afk image.
  WHY="Recreate: its forwarders are down and no Sandbox is made or deleted until it is back"
  FENCE=$(h template afk-cell-fence "$TGZ" --namespace "$NS" -f "$CELL/$CELL_VALUES" ${KEY[@]+"${KEY[@]}"} --set part=fence)
  WEBHOOKS=$(grep -c '^kind: MutatingWebhookConfiguration' <<<"$FENCE" || true)
  VERIFYING=$(grep -c '^kind: ValidatingWebhookConfiguration' <<<"$FENCE" || true)
  [ "$WEBHOOKS" = 0 ] || WHY="$WHY, and its placing webhook refuses new pods in the cell's client namespaces"
  [ "$VERIFYING" = 0 ] || WHY="$WHY, and its verifying webhook refuses new pods there that name an afk image"
  [ -z "${STUCK:-}" ] || WHY="it puts back an agent that can't start or takes no orders ($STUCK); $WHY"
  restart "$NS" Deployment/afk-cell-agent "$WHY"
  declare_check
  applying || exit 0
  k -n "$NS" rollout status deploy/afk-cell-agent --timeout=180s
  # The verify that follows reads the cell's Zot again in diff mode, so the
  # apply ends once it answers (AFK-9976).
  if [ -n "$AGENT_IMAGE" ]; then
    rc=0; zot_held || rc=$?
    case "$rc" in
      0) echo "the cell's Zot answers again after the install" ;;
      1) echo "installed, but the cell's Zot no longer holds $AGENT_IMAGE: $HELD" >&2; exit 2 ;;
      3) echo "installed, but $ZOT_SAID" >&2; exit 2 ;;
      *) echo "installed, but $UNREACHED ($ZOT_SAID)" >&2; exit 2 ;;
    esac
  fi
  echo "✓ cell $CELL_NAME's fence and values at chart $VERSION"
  exit 0
fi

# Directly: a cell's first day, or a cell its fence target hasn't evaluated yet.
refuse_direct "$NS"
# The chart this checkout packages, stamped with the agent's own image
# (AFK-7337): AFK_AGENT_IMAGE where the caller names it, as the local
# sample's up.sh names the one it built, and otherwise the one the live hub
# names (AFK_CELL_CHART_AGENT_IMAGE on its Deployment afk-hub), which its
# Zot holds. Or, where AFK_CELL_CHART names one a release built (a full
# copy's, AFK-3161, run from a tree with no git history to package from),
# that package, already stamped.
if [ -n "${AFK_CELL_CHART:-}" ]; then
  VERSION=$(tar -xzOf "$AFK_CELL_CHART" afk-cell/Chart.yaml | sed -n 's/^version: *//p')
  # sha256sum where a full copy's Linux job has it, shasum on a Mac (AFK-12421).
  DIGEST="sha256:$( (if command -v sha256sum >/dev/null; then sha256sum "$AFK_CELL_CHART"; else shasum -a 256 "$AFK_CELL_CHART"; fi) | cut -d' ' -f1)"
  mkdir -p "$DIR/dist"
  [ "$AFK_CELL_CHART" -ef "$DIR/dist/afk-cell-$VERSION.tgz" ] || cp "$AFK_CELL_CHART" "$DIR/dist/afk-cell-$VERSION.tgz"
else
  if [ -z "${AFK_AGENT_IMAGE:-}" ]; then
    AFK_AGENT_IMAGE=$(kubectl --context "$HUB_KUBE_CONTEXT" -n afk get deploy afk-hub -o jsonpath='{.spec.template.spec.containers[?(@.name=="afk")].env[?(@.name=="AFK_CELL_CHART_AGENT_IMAGE")].value}')
    [ -n "$AFK_AGENT_IMAGE" ] || { echo "the hub on $HUB_KUBE_CONTEXT names no agent image, and AFK_AGENT_IMAGE names none: a chart without one runs no agent (AFK-7337)" >&2; exit 2; }
  fi
  read -r VERSION DIGEST < <(AFK_AGENT_IMAGE="$AFK_AGENT_IMAGE" "$DIR/package.sh")
fi
TGZ="$DIR/dist/afk-cell-$VERSION.tgz"
release_key
echo "afk-cell $VERSION ($DIGEST)"
AGENT_IMAGE=$(h show values "$TGZ" | python3 -I -c 'import re,sys; m=re.search(r"^agentImage:[ \t]*[\x22\x27]?([^\s\x22\x27#]*)", sys.stdin.read(), re.M); print(m.group(1) if m else "")')
[ -n "$AGENT_IMAGE" ] || { echo "afk-cell $VERSION names no agent image, so it runs no agent (AFK-7337)" >&2; exit 2; }

# The agent's own image into the cell's Zot (AFK-4677, AFK-7337), which
# syncs afk/** from the hub through the agent, so a pod made with no agent
# running has nothing to pull through. held: whether the cell's Zot holds
# it, read anonymously through a port-forward; where an agent runs, that
# read syncs it through the agent. HAND: a person's steps where nothing
# here can put it there.
held() {
  local port pf
  port=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  kubectl --context "$CELL_KUBE_CONTEXT" -n "$NS" port-forward svc/zot "$port:443" >/dev/null 2>&1 3>&- & pf=$!
  forwarded "$pf" "$port" "the cell's Zot on $CELL_KUBE_CONTEXT" || { kill "$pf" 2>/dev/null || true; return 2; }
  HELD=$(python3 -I "$DIR/agent-image-held.py" "https://127.0.0.1:$port" "$AGENT_IMAGE" ${KEY[@]+signed}) || { kill "$pf" 2>/dev/null || true; return 1; }
  kill "$pf" 2>/dev/null || true
}
HAND="Copy it into the cell's Zot by hand, as \"The agent's image, copied by hand\" in afk's document \"A cell's fence changes by delivery\" says (AFK-4677)"
# The builder's password, where the caller hands install.sh a file to mint
# it into (AFK_CELL_ZOT_BUILDER_FILE): only on a new cell, whose zot-builder
# Secret this makes before the chart, which keeps a password it finds. The
# password goes only into that file (mode 600) and the Secret, never on a
# command line, and the file is deleted once the copy is done. A cell whose
# Secret is already there is never read for it.
# Set before anything is minted, so a run that stops after it leaves no file.
MINTED=
trap 'rm -rf "$WORK"; [ -z "$MINTED" ] || rm -f "$AFK_CELL_ZOT_BUILDER_FILE"' EXIT
k create namespace "$NS" --dry-run=client -o yaml | k apply -f - >/dev/null
k label namespace "$NS" "afk.dev-squad.com/cell=$CELL_NAME" --overwrite >/dev/null
if k -n "$NS" get service zot >/dev/null 2>&1; then
  # A cell that runs: its Zot syncs the image through its agent before anything restarts.
  held || { echo "afk-cell $VERSION runs the agent from $AGENT_IMAGE, and ${HELD:-the cell's Zot can't be read}: not installed. $HAND" >&2; exit 2; }
  echo "the cell's Zot holds $AGENT_IMAGE, which afk-cell $VERSION runs the agent from"
elif [ -n "${AFK_CELL_ZOT_BUILDER_FILE:-}" ] && ! k -n "$NS" get secret zot-builder >/dev/null 2>&1; then
  MINTED=1
  (umask 077; python3 -I -c 'import secrets; print("builder:" + secrets.token_urlsafe(24), end="")' > "$AFK_CELL_ZOT_BUILDER_FILE")
  # From the file's own bytes into the Secret, with Helm's marks, so the
  # chart's release takes it over; no newline, which the Secret would keep
  # and zot-copy.py's sign-in lack (AFK-10196).
  python3 -I - "$AFK_CELL_ZOT_BUILDER_FILE" "$NS" <<'PY2' | k apply -f - >/dev/null
import base64, json, sys
password = open(sys.argv[1], "rb").read().split(b":", 1)[1]
print(json.dumps({"apiVersion": "v1", "kind": "Secret", "type": "Opaque",
  "metadata": {"name": "zot-builder", "namespace": sys.argv[2], "labels": {"app.kubernetes.io/managed-by": "Helm"},
               "annotations": {"meta.helm.sh/release-name": "afk-cell", "meta.helm.sh/release-namespace": sys.argv[2]}},
  "data": {"username": base64.b64encode(b"builder").decode(), "password": base64.b64encode(password).decode()}}))
PY2
fi

: > "$WORK/join.yaml"; chmod 600 "$WORK/join.yaml"
if ! k -n "$NS" get secret afk-cell-identity >/dev/null 2>&1; then
  TOKEN="${2:-}"
  if [ -z "$TOKEN" ]; then
    TOKEN=$(kubectl --context "$HUB_KUBE_CONTEXT" -n afk exec deploy/afk-hub -c afk -- node seed/cell-join-token.mjs ${CELL_WILDCARD_DOMAIN:+"$CELL_WILDCARD_DOMAIN"})
  fi
  printf 'joinToken: %s\n' "$TOKEN" > "$WORK/join.yaml"
  unset TOKEN
fi

# The cell's release, installed so this run's values land last (AFK-14622).
# Once the hub names a newer chart, as up.sh's publish does before its cell
# step, the cell's agent upgrades afk-cell itself, reusing the values of the
# revision before (cell-agent/agent.mts, upgradeTo). So: while the newest
# revision reads pending-*, the agent's upgrade is still writing it, and this
# waits; where Helm still says another operation is in progress, it waits and
# tries again; and where a revision newer than this run's appears once
# everything has settled, the agent's upgrade landed after this one, and this
# installs again. Any other helm failure stops the run, as before. It says
# which of those happened. The bound, AFK_CELL_SETTLE_BOUND seconds (600),
# is the longest it waits in all: an agent's upgrade of afk-cell writes its
# revision within a minute or two, so a revision still pending after 10
# minutes is one a helm run that ended unfinished left (an agent pod
# replaced mid-upgrade), which nothing will settle, and the run stops naming
# it rather than wait forever. AFK_CELL_SETTLE_POLL (5 s) is how often it
# looks, which a test sets shorter.
newest_cell() {
  # Nothing where afk-cell has no release yet (a cell's first install), or
  # helm can't read it, when the install below says why.
  h history afk-cell --namespace "$NS" --max 1 --output json 2>/dev/null \
    | python3 -I -c 'import json,sys; r=(json.load(sys.stdin) or [{}])[-1]; print(r.get("revision", ""), r.get("status", ""), r.get("chart", ""))' 2>/dev/null || true
}
# agents_revision REVISION: y where the agent's own upgrade wrote it, which
# alone sets chart.version on the cell's release here (a delivery does too,
# but never runs where this does). Only that key is read and printed.
agents_revision() {
  h get values afk-cell --namespace "$NS" --revision "$1" --output json 2>/dev/null \
    | python3 -I -c 'import json,sys; d=json.load(sys.stdin) or {}; print("y" if isinstance(d.get("chart"), dict) and d["chart"].get("version") else "")' 2>/dev/null || true
}
cell_release() {
  local bound=${AFK_CELL_SETTLE_BOUND:-600} poll=${AFK_CELL_SETTLE_POLL:-5} start=$SECONDS rev status chart ours="" waited="" tried=""
  while :; do
    read -r rev status chart <<< "$(newest_cell)"
    case "$status" in
      pending-*)
        if (( SECONDS - start >= bound )); then
          echo "the cell's release afk-cell still reads revision $rev $status after ${bound} s, longer than any upgrade of it takes: a helm run that ended unfinished left it, and nothing will settle it. Once nothing is upgrading the cell, \`helm --kube-context $CELL_KUBE_CONTEXT rollback afk-cell --namespace $NS\` clears it; then run this again" >&2
          exit 2
        fi
        [ -n "$waited" ] || echo "the cell's agent is upgrading afk-cell itself (revision $rev, $status): waiting for it to settle"
        waited=1
        sleep "$poll"
        continue ;;
    esac
    if [ -n "$ours" ]; then
      [ "$rev" != "$ours" ] || { echo "✓ afk-cell revision $ours, this run's, is the newest and carries $CELL_VALUES"; return 0; }
      echo "the cell's agent upgraded afk-cell itself after this run's install (revision $rev, over $ours): installing again, so $CELL_VALUES lands last"
    elif [ "$chart" = "afk-cell-$VERSION" ] && [ -n "$(agents_revision "$rev")" ]; then
      echo "the cell's agent upgraded afk-cell to $VERSION itself before this run's install (revision $rev): installing over it, so $CELL_VALUES lands last"
    elif [ "$chart" = "afk-cell-$VERSION" ]; then
      echo "afk-cell already runs $VERSION (revision $rev, this script's last install): installing again with $CELL_VALUES"
    elif [ -n "$rev" ]; then
      echo "afk-cell reads revision $rev ($chart, $status), and its agent hasn't upgraded it to $VERSION: installing $VERSION first"
    fi
    # Only a retry spends the bound: once nothing is pending, a run always
    # makes its first install.
    if [ -n "$tried" ] && (( SECONDS - start >= bound )); then
      echo "afk-cell kept changing under this run for ${bound} s (the agent's upgrade landing after this run's install, or Helm saying another operation was in progress), so $CELL_VALUES may not be the newest revision's: run this again" >&2
      exit 2
    fi
    tried=1
    if h upgrade --install afk-cell "$TGZ" \
      --namespace "$NS" -f "$CELL/$CELL_VALUES" -f "$WORK/join.yaml" ${KEY[@]+"${KEY[@]}"} --set part=cell --server-side=false \
      > "$WORK/upgrade.out" 2> "$WORK/upgrade.err"; then
      cat "$WORK/upgrade.out"; cat "$WORK/upgrade.err" >&2
      ours=$(sed -n 's/^REVISION: *//p' "$WORK/upgrade.out"); ours=${ours%%$'\n'*}
      [ -n "$ours" ] || read -r ours _ <<< "$(newest_cell)"
      # A helm that names no revision, and has none to read, leaves nothing to compare.
      [ -n "$ours" ] || return 0
      continue
    fi
    cat "$WORK/upgrade.out"
    if grep -q 'another operation (install/upgrade/rollback) is in progress' "$WORK/upgrade.err"; then
      echo "helm says another operation on afk-cell is in progress, the cell's agent's own upgrade: waiting to try again"
      sleep "$poll"
      continue
    fi
    cat "$WORK/upgrade.err" >&2
    exit 1
  done
}

# Two releases of the one chart: the fence (the agent's cluster-scoped RBAC
# and the admission policy that holds it), which only this installs, and the
# cell itself, which the agent upgrades from then on. Client-side (Helm 4
# applies server-side by default), as the agent's own upgrades are.
state_read "$TGZ"
h upgrade --install afk-cell-fence "$TGZ" \
  --namespace "$NS" -f "$CELL/$CELL_VALUES" ${KEY[@]+"${KEY[@]}"} --set part=fence --server-side=false
cell_release
# A new cell's Zot, up beside an agent that waits for its image: copied in
# from the hub's Zot with the password minted above, where the hub shares
# the cell's cluster, as zot-copy.py reaches both through one context, and
# the agent's pod made again to pull it; otherwise a person copies it.
k -n "$NS" rollout status deploy/zot --timeout=600s
if ! held; then
  if [ -n "$MINTED" ] && [ "$HUB_KUBE_CONTEXT" = "$CELL_KUBE_CONTEXT" ]; then
    repo=${AGENT_IMAGE%%:*} tag=${AGENT_IMAGE#*:} digest=${AGENT_IMAGE#*@}; tag=${tag%%@*}
    ZOT_COPY_TO_AUTH_FILE="$AFK_CELL_ZOT_BUILDER_FILE" python3 -I "$DIR/zot-copy.py" afk "$NS" "$repo" "$tag" "$CELL_KUBE_CONTEXT" "$repo@$digest" | tail -1
    if [ ${#KEY[@]} -gt 0 ]; then
      ZOT_COPY_TO_AUTH_FILE="$AFK_CELL_ZOT_BUILDER_FILE" python3 -I "$DIR/zot-copy.py" afk "$NS" "$repo" "sha256-${digest#sha256:}.sig" "$CELL_KUBE_CONTEXT" | tail -1
    fi
    held || { echo "afk-cell $VERSION runs the agent from $AGENT_IMAGE, and after the copy ${HELD:-the cell's Zot can't be read}" >&2; exit 2; }
    k -n "$NS" delete pod -l app=afk-cell-agent --wait=false >/dev/null
    echo "✓ the cell's Zot holds $AGENT_IMAGE, copied from the hub's"
  else
    echo "afk-cell $VERSION runs the agent from $AGENT_IMAGE, and ${HELD:-the cell's Zot can't be read}: the agent waits for it. $HAND, and its pod pulls it at its next try" >&2
    exit 2
  fi
fi
k -n "$NS" rollout status deploy/afk-cell-agent --timeout=180s
echo "✓ cell $CELL_NAME at chart $VERSION"
