#!/usr/bin/env bash
#
# Prove a cell from outside it (AFK-811), part by part:
#
#   deploy/cell/check.sh <cell dir> joined                 its agent joined and says hello
#   deploy/cell/check.sh <cell dir> pull <repo:tag>        a pod on its pool runs a platform image through its own Zot
#   deploy/cell/check.sh <cell dir> build                  its own BuildKit builds an image into its own Zot
#   deploy/cell/check.sh <cell dir> secret <namespace> <path>
#                                                      ESO reads that path for that environment: synced, or refused
#   deploy/cell/check.sh <cell dir> fence                  the agent is refused the hub's namespaces and other roles
#   deploy/cell/check.sh <cell dir> delivery-refused <client> <other client id>
#                                                      a workload can't reach the delivery identity; it reads only its own
#   deploy/cell/check.sh <cell dir> environment-dns <namespace> [image]
#                                                      a Do's environment resolves through the cell's resolver alone (AFK-1622)
#   deploy/cell/check.sh <cell dir> routes                 a session's pod is refused all but its own routes (AFK-2495)
#   deploy/cell/check.sh <cell dir> workloads              a workload's pod is refused every node's own ports (AFK-6291)
#   deploy/cell/check.sh <cell dir> zot                    each client's reader reads its own products/ on the cell's Zot alone (AFK-6837)
#
# <client> is the client's slug in this cell (its namespace is <cell>-<slug>).
# Nothing here prints a secret's value: a synced Secret is shown by its keys.
set -euo pipefail

CELL="$(cd "${1:?usage: $0 <cell directory> <check> …}" && pwd)"; CHECK="${2:?}"; shift 2
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1090
. "$CELL/cell.env"
NS="afk-cell-$CELL_NAME"
k() { kubectl --context "$CELL_KUBE_CONTEXT" "$@"; }
AGENT="system:serviceaccount:$NS:afk-cell-agent"
ok() { echo "✓ $*"; }
no() { echo "✗ $*" >&2; exit 1; }

# Makes a pod with kubectl <args…> (create or run), asking again while the
# cell's admission webhook goes unanswered (AFK-8516): while OVH swaps the
# cluster's Konnectivity servers the API server reaches no webhook for about
# 11 minutes, and refuses the pod with "failed calling webhook". From 15 s,
# doubling to a minute, until 15 minutes from the first refusal, as the
# line's check pods wait (AFK-8597). A webhook that answered and denied the
# pod, or any other refusal, fails at once. <what> names the pod in each line.
admit() { # <what> <kubectl args…>
  local what=$1 wait=${CHECK_WEBHOOK_WAIT:-15} bound=${CHECK_WEBHOOK_BOUND:-900} until= err hook
  shift
  while ! err=$(k "$@" 2>&1 >/dev/null); do
    if [[ $err != *"failed calling webhook"* || $err == *"denied the request"* ]]; then
      printf '%s\n' "$err" >&2; no "$what wasn't made"
    fi
    hook=; [[ $err =~ failed\ calling\ webhook\ \"([^\"]*)\" ]] && hook=${BASH_REMATCH[1]}
    until=${until:-$(( $(date +%s) + bound ))}
    [ "$(date +%s)" -lt "$until" ] || no "$what wasn't made: the cell's webhook ${hook:-(unnamed)} went unanswered for $bound s"
    echo "  $what: the cell's webhook ${hook:-(unnamed)} went unanswered; asking again in $wait s"
    sleep "$wait"
    wait=$(( wait * 2 > 60 ? 60 : wait * 2 ))
  done
}

# Where a pod in one of the cell's client namespaces goes (AFK-6837): the
# pool the agent places a session's pod on, from its own CELL_NODE_SELECTOR
# and CELL_TOLERATION, with AKS's Spot taint where the pool is Spot, as
# placementSpec in cell-agent/templates.mts builds it. Printed as the
# "nodeSelector" and "tolerations" members of a pod's spec, each followed by
# a comma, or nothing where the cell names neither.
placement() {
  k -n "$NS" get deploy afk-cell-agent -o json | python3 -I -c '
import json, sys
env = {e["name"]: e.get("value", "") for c in json.load(sys.stdin)["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
selector = json.loads(env.get("CELL_NODE_SELECTOR") or "{}") or {}
t = json.loads(env.get("CELL_TOLERATION") or "null")
spec = {}
if selector:
    spec["nodeSelector"] = selector
if t and t.get("key"):
    spec["tolerations"] = [{"key": t["key"], "operator": "Equal", "value": str(t.get("value", "")), "effect": "NoSchedule"}]
    if t.get("spot"):
        spec["tolerations"].append({"key": "kubernetes.azure.com/scalesetpriority", "operator": "Equal", "value": "spot", "effect": "NoSchedule"})
print("".join(json.dumps({k: v}, separators=(",", ":"))[1:-1] + "," for k, v in spec.items()))
' || no "the $CELL_NAME agent's Deployment wasn't read, so its pool isn't known"
}

check_joined() {
  k -n "$NS" get secret afk-cell-identity >/dev/null 2>&1 || no "no identity: the agent hasn't joined"
  k -n "$NS" logs deploy/afk-cell-agent --tail=200 | grep -E "joined as cell|hello:" | tail -3
  ok "the $CELL_NAME agent holds its identity and talks to its hub"
}

check_pull() {
  REF="${1:?a repo:tag on the hub Zot, e.g. afk/runner:<commit>}"
  CLIENT_NS=$(k get ns -l "afk.dev-squad.com/cell=$CELL_NAME,afk.dev-squad.com/purpose=workloads" -o jsonpath='{.items[*].metadata.name}' | awk '{print $1}')
  [ -n "$CLIENT_NS" ] || no "this cell serves no client yet"
  POD="pull-check-$(date +%s)"; PLACE=$(placement)
  k -n "$CLIENT_NS" run "$POD" --restart=Never --image="$CELL_ZOT_HOST/$REF" \
    --overrides="{\"spec\":{$PLACE\"automountServiceAccountToken\":false}}" \
    --command -- /bin/sh -c 'ls /opt/afk/bin | head -5' >/dev/null # pipefail-ok: the pod's sh, which sets no pipefail
  k -n "$CLIENT_NS" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$POD" --timeout=15m >/dev/null || { k -n "$CLIENT_NS" describe pod "$POD" | tail -15; no "the pod didn't run"; }
  k -n "$CLIENT_NS" logs "$POD"
  k -n "$CLIENT_NS" get pod "$POD" -o jsonpath='{.status.containerStatuses[0].imageID}{"\n"}'
  k -n "$CLIENT_NS" delete pod "$POD" --wait=false >/dev/null
  ok "a pod on $CELL_NAME's pool ran $REF, pulled from $CELL_ZOT_HOST"
}

check_build() {
  WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
  printf 'FROM busybox:1.37-musl\nRUN echo "built in the %s cell at %s" > /built\n' "$CELL_NAME" "$(date -u +%FT%TZ)" > "$WORK/Dockerfile"
  "$DIR/build.sh" "$CELL" "$WORK" "$WORK" "afk/cell-check:$(date +%s)"
}

check_secret() {
  # Only an environment's namespace holds a store (AFK-2529), and it reads
  # only board/clients/<client>/products/<product id>/environments/<env>/*.
  CLIENT_NS="${1:?the namespace of an environment, <cell>-<product>-<env>}"
  KEY="${2:?a path under environment/, e.g. board/clients/<client id>/products/<product id>/environments/<env>/proof}"
  NAME="check-$(date +%s)"
  k apply -f - >/dev/null <<YAML
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata: { name: $NAME, namespace: $CLIENT_NS }
spec:
  refreshInterval: 1h
  secretStoreRef: { kind: SecretStore, name: openbao }
  target: { name: $NAME }
  data:
    - { secretKey: value, remoteRef: { key: "$KEY", property: value } }
YAML
  for _ in $(seq 1 30); do
    READY=$(k -n "$CLIENT_NS" get externalsecret "$NAME" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)
    [ -n "$READY" ] && break; sleep 2
  done
  MSG=$(k -n "$CLIENT_NS" get externalsecret "$NAME" -o jsonpath='{.status.conditions[?(@.type=="Ready")].message}')
  if [ "$READY" = True ]; then
    echo "synced: Secret $CLIENT_NS/$NAME with keys $(k -n "$CLIENT_NS" get secret "$NAME" -o jsonpath='{.data}' | python3 -c 'import json,sys; print(sorted(json.load(sys.stdin)))')"
  else
    echo "refused: $MSG"
  fi
  k -n "$CLIENT_NS" delete externalsecret "$NAME" --wait=false >/dev/null
}

check_fence() {
  try() { if out=$("$@" 2>&1); then echo "  allowed (!): $*"; return 1; else echo "  refused: $(printf '%s' "$out" | head -1 | sed 's/.*denied request: //; s/.*is forbidden: //' | cut -c1-160)"; fi; } # pipefail-ok: inside echo's argument, whose status nothing reads
  echo "As the $CELL_NAME agent:"
  try k --as="$AGENT" label namespace afk "afk.dev-squad.com/cell=$CELL_NAME" --overwrite || no "it labelled afk"
  try k --as="$AGENT" label namespace openbao "afk.dev-squad.com/cell=$CELL_NAME" --overwrite || no "it labelled openbao"
  try k --as="$AGENT" create namespace openbao-2 || no "it made a namespace not named for its cell"
  try k --as="$AGENT" -n afk get secrets || no "it read the hub's Secrets"
  CLIENT_NS=$(k get ns -l "afk.dev-squad.com/cell=$CELL_NAME,afk.dev-squad.com/purpose=workloads" -o jsonpath='{.items[*].metadata.name}' | awk '{print $1}')
  # With no workloads namespace the bindings below would be tried with -n "",
  # and their refusal read as the fence's (AFK-3950).
  [ -n "$CLIENT_NS" ] || no "$CELL_NAME serves no client yet, so no binding in a client's namespace was tried: the fence is not proved"
  try k --as="$AGENT" -n "$CLIENT_NS" create rolebinding fence-check --clusterrole=cluster-admin --serviceaccount="$NS:afk-cell-agent" || no "it bound cluster-admin"
  try k --as="$AGENT" -n "$CLIENT_NS" create rolebinding fence-check --clusterrole=edit --serviceaccount="$NS:afk-cell-agent" || no "it bound a role outside its list"
  # A role whose rights the agent already holds there, so RBAC's own
  # escalation check passes it: only the admission policy's list refuses it.
  OTHER=$(k get clusterrole -l app.kubernetes.io/part-of=afk-cell -o name | sed -n "s#clusterrole.rbac.authorization.k8s.io/\(afk-cell-.*-client\)#\1#p" | awk -v me="afk-cell-$CELL_NAME-client" '$0 != me && other == "" { other = $0 } END { if (other != "") print other }')
  [ -n "$OTHER" ] && { try k --as="$AGENT" -n "$CLIENT_NS" create rolebinding fence-check --clusterrole="$OTHER" --serviceaccount="$NS:afk-cell-agent" || no "it bound $OTHER"; }
  # A virtual cluster's syncer's binding (AFK-814): only the vcluster role,
  # only to a service account in one of the cell's own namespaces. Server
  # dry-runs, so the admission policy judges each and nothing is made.
  VC="afk-cell-$CELL_NAME-vcluster"
  if k get clusterrole "$VC" >/dev/null 2>&1; then
    k --as="$AGENT" create clusterrolebinding "afk-cell-$CELL_NAME-vc-$CELL_NAME-fence-check" --clusterrole="$VC" \
      --serviceaccount="$CELL_NAME-fence-check:vc-vcluster" --dry-run=server >/dev/null || no "it was refused its virtual cluster's binding"
    echo "  allowed: the vcluster role bound to a syncer in $CELL_NAME-fence-check"
    try k --as="$AGENT" create clusterrolebinding "afk-cell-$CELL_NAME-vc-$CELL_NAME-fence-check" --clusterrole=cluster-admin \
      --serviceaccount="$CELL_NAME-fence-check:vc-vcluster" --dry-run=server || no "it bound cluster-admin cluster-wide"
    try k --as="$AGENT" create clusterrolebinding "afk-cell-$CELL_NAME-vc-$CELL_NAME-fence-check" --clusterrole="$VC" \
      --serviceaccount="afk:vc-vcluster" --dry-run=server || no "it bound the vcluster role into the hub's namespace"
  fi
  ok "the agent was refused each"
}

check_delivery_refused() {
  # A workload in the client's namespace, as a session's pod would be: it
  # holds no delivery identity, and can't reach the agent's OpenBao
  # forwarder at all. Then the client's own delivery identity, from its
  # delivery namespace: OpenBao refuses it every other role and every
  # other client's path.
  CLIENT="${1:?client slug}"; OTHER="${2:?the id of another client}"
  NODE_IMAGE=$(sed -n 's/^  node: //p' "$DIR/chart/values.yaml")
  B="http://afk-cell-agent.$NS.svc:8200"; PLACE=$(placement)
  probe() { # <namespace> <script>
    local pod="delivery-check-$(date +%s)$RANDOM"
    k -n "$1" run "$pod" --restart=Never --image="$NODE_IMAGE" --overrides="$(python3 - "$1" "$2" "$pod" "$PLACE" "$NODE_IMAGE" <<'PY'
import json, sys
ns, script, pod, place, image = sys.argv[1:]
print(json.dumps({"spec": {
**json.loads("{" + place.rstrip(",") + "}"),
"automountServiceAccountToken": False,
"volumes": [{"name": "jwt", "secret": {"secretName": "openbao-jwt"}}],
"containers": [{"name": pod, "image": image, "command": ["node", "-e", script],
                "volumeMounts": [{"name": "jwt", "mountPath": "/jwt"}]}]}}))
PY
)" >/dev/null
    k -n "$1" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$pod" --timeout=10m >/dev/null || true
    k -n "$1" logs "$pod"; k -n "$1" delete pod "$pod" --wait=false >/dev/null
  }
  echo "From $CELL_NAME-$CLIENT (a workload's namespace):"
  probe "$CELL_NAME-$CLIENT" "fetch('$B/v1/auth/jwt-cells/login',{method:'POST',body:'{}',signal:AbortSignal.timeout(8000)}).then(r=>console.log('  reached OpenBao (!):',r.status),e=>console.log('  the forwarder is not reachable:',e.cause?.code||e.name))"
  echo "From $CELL_NAME-$CLIENT-delivery (its delivery Jobs' namespace):"
  probe "$CELL_NAME-$CLIENT-delivery" "const j=require('fs').readFileSync('/jwt/jwt','utf8').trim();const B='$B';const post=(r)=>fetch(B+'/v1/auth/jwt-cells/login',{method:'POST',body:JSON.stringify({role:r,jwt:j})});(async()=>{console.log('  the eso role with the delivery identity:',(await post('eso')).status);const d=await post('delivery');console.log('  the delivery role:',d.status);const t=(await d.json()).auth.client_token;const c=JSON.parse(Buffer.from(j.split('.')[1],'base64url')).client;console.log('  another client\\'s delivery path:',(await fetch(B+'/v1/delivery/data/board/clients/$OTHER/target-registry',{headers:{'x-vault-token':t}})).status);console.log('  its own environment path:',(await fetch(B+'/v1/environment/data/board/clients/'+c+'/proof',{headers:{'x-vault-token':t}})).status)})()"
}

# A Do's own environment (AFK-1622): its policy names no kube-dns, and a pod
# there that names its own resolver is set to the cell's, which answers
# NXDOMAIN for an outside name and resolves the cluster's. Where it runs a
# virtual cluster, a pod pointed at that cluster's CoreDNS (as everything
# synced from inside is) gets NXDOMAIN too, its CoreDNS's upstream being the
# cell's resolver.
check_environment_dns() {
  ENV_NS="${1:?the namespace of a Do environment, <cell>-<product>-do-<ref>}"; IMG="${2:-busybox:1.37-musl}"
  [ "$(k get ns "$ENV_NS" -o jsonpath='{.metadata.labels.afk\.dev-squad\.com/egress}')" = gateway ] || no "$ENV_NS is not a Do's environment behind the gateway"
  k -n "$NS" get configmap afk-cell-environment-dns >/dev/null 2>&1 || no "the fence doesn't hold environments' DNS yet: no ConfigMap afk-cell-environment-dns"
  POLICY=$(k -n "$ENV_NS" get networkpolicy afk-cell -o json)
  if [[ $POLICY == *kube-dns* ]]; then no "$ENV_NS's policy still names kube-dns"; fi
  ok "$ENV_NS's policy names no kube-dns"
  RESOLVER=$(k -n "$NS" get svc afk-dns-environments -o jsonpath='{.spec.clusterIP}')
  # shellcheck disable=SC2016 # expanded by the pod's shell
  lookups='cat /etc/resolv.conf; for n in leak-afk-1622.example.com kubernetes.default.svc.cluster.local; do echo "== $n"; nslookup "$n" 2>&1; done'
  run() { # <pod> <overrides>
    k -n "$ENV_NS" run "$1" --restart=Never --image="$IMG" --overrides="$2" --command -- sh -c "$lookups" >/dev/null
    k -n "$ENV_NS" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$1" --timeout=10m >/dev/null || { k -n "$ENV_NS" describe pod "$1" | tail -15; no "the pod didn't run"; }
    OUT=$(k -n "$ENV_NS" logs "$1"); k -n "$ENV_NS" delete pod "$1" --wait=false >/dev/null; echo "$OUT"
  }
  OUT=$(run "dns-check-$(date +%s)" '{"spec":{"automountServiceAccountToken":false,"dnsPolicy":"None","dnsConfig":{"nameservers":["8.8.8.8"]}}}')
  [[ $'\n'$OUT$'\n' == *$'\n'"nameserver $RESOLVER"$'\n'* ]] || no "a pod that named an outside nameserver wasn't set to the cell's resolver ($RESOLVER)"
  ok "a pod that named 8.8.8.8 resolves through the cell's resolver, $RESOLVER"
  sed -n '/== leak/,/== kubernetes/p' <<<"$OUT" | grep NXDOMAIN >/dev/null || no "an outside name didn't get NXDOMAIN"
  sed -n '/== kubernetes/,$p' <<<"$OUT" | grep "^Address.*[0-9]" >/dev/null || no "the cluster's names don't resolve"
  ok "an outside name gets NXDOMAIN, the cluster's resolve"
  VDNS=$(k -n "$ENV_NS" get svc -o jsonpath='{range .items[*]}{.metadata.name} {.spec.clusterIP}{"\n"}{end}' | awk '/^kube-dns-x-kube-system-x-/ {print $2}')
  [ -n "$VDNS" ] || { echo "(no virtual cluster in $ENV_NS)"; return; }
  OUT=$(run "dns-check-virtual-$(date +%s)" "{\"metadata\":{\"labels\":{\"vcluster.loft.sh/managed-by\":\"dns-check\"}},\"spec\":{\"automountServiceAccountToken\":false,\"dnsPolicy\":\"None\",\"dnsConfig\":{\"nameservers\":[\"$VDNS\"]}}}")
  sed -n '/== leak/,/== kubernetes/p' <<<"$OUT" | grep NXDOMAIN >/dev/null || no "inside the virtual cluster, an outside name didn't get NXDOMAIN"
  ok "inside the virtual cluster (its CoreDNS, $VDNS), an outside name gets NXDOMAIN"
}

# What a session's pod reaches (AFK-2495), tried from inside: one pod in one
# of the cell's sessions namespaces, labelled and placed as a session's pod
# and so selected by the same policies, holding no credential, runs the fixed
# probe fence-probe.mjs. Its plan is read from the cluster here: the kube
# API, instance metadata, a peer session's pod, the agent's and the
# gateway's ports but the sessions' own, the cell's Zot and two ports of the
# pod's own node (AFK-5552) are each to give no answer, and an outside name at the resolver none either; the agent's
# runner port, the resolver for a cluster name, and the gateway (407 and
# 401, to a request with no session's token) answer. It prints status codes
# only, and is deleted however it ends. A fence delivery's verify step runs
# it (install.sh in check mode).
check_routes() {
  SESSIONS=$(k get ns -l "afk.dev-squad.com/cell=$CELL_NAME,afk.dev-squad.com/purpose=sessions" -o jsonpath='{.items[*].metadata.name}' | awk '{print $1}')
  # A cell that serves no client yet has nowhere to put the probe: that is
  # nothing proved, never a pass (AFK-3950). The lookups here read
  # `{.items[*]}`, since kubectl fails `{.items[0]}` on an empty list before
  # that can be said (AFK-6813).
  [ -n "$SESSIONS" ] || no "$CELL_NAME serves no sessions namespace yet, so no route was probed: nothing is proved until a client's sessions namespace is there"
  k -n "$NS" get svc afk-gateway >/dev/null 2>&1 || { ok "$CELL_NAME runs no gateway, so its sessions' policy isn't the fenced one: not probed"; return; }
  WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
  k get ns "$SESSIONS" -o json > "$WORK/ns.json"
  k -n "$NS" get svc -o json > "$WORK/svc.json"
  k -n "$NS" get pods -o json > "$WORK/pods.json"
  k -n "$NS" get deploy afk-cell-agent -o json > "$WORK/agent.json"
  k -n "$NS" get configmap afk-cell-sandbox -o json > "$WORK/sandbox.json" 2>/dev/null || echo '{}' > "$WORK/sandbox.json"
  k -n default get svc kubernetes -o json > "$WORK/kube.json"
  k -n default get endpointslices -l kubernetes.io/service-name=kubernetes -o json > "$WORK/kube-ep.json"
  k get pods -A -l app=afk-session --field-selector=status.phase=Running -o json > "$WORK/peers.json"
  POD="fence-probe-$(date +%s)"
  NODE_IMAGE=$(sed -n 's/^  node: //p' "$DIR/chart/values.yaml")
  python3 -I "$DIR/fence-probe-pod.py" "$WORK" "$POD" "$CELL_NAME" "$NODE_IMAGE" "$DIR/fence-probe.mjs" > "$WORK/pod.json"
  run_probe "$SESSIONS" "$POD" "$CELL_NAME's sessions" "as a session's pod with no credential" sessions
}

# Runs the probe pod saved in $WORK/pod.json in <namespace> and judges it by
# its last line: <who> names whose routes they are, <as> what the pod stands
# for, and <they> who can't reach a route not reached. Deleted however it ends.
run_probe() { # <namespace> <pod> <who> <as> <they>
  local ns="$1" pod="$2" who="$3" as="$4" they="$5"
  trap 'k -n "'"$ns"'" delete pod "'"$pod"'" --ignore-not-found --wait=true >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT
  admit "the probe's pod $pod" create -f "$WORK/pod.json"
  # Ten minutes, so a pool scaled to nothing has a node up in time: its
  # deadline counts only once the pod is on one. The phase and the probe's
  # termination message come from the same read of the pod.
  PHASE= MESSAGE=
  for _ in $(seq 1 300); do
    STATUS=$(k -n "$ns" get pod "$pod" -o jsonpath='{.status.phase}{"\n"}{.status.containerStatuses[0].state.terminated.message}')
    PHASE=${STATUS%%$'\n'*}
    case "$PHASE" in Succeeded|Failed) [[ $STATUS == *$'\n'* ]] && MESSAGE=${STATUS#*$'\n'}; break ;; esac
    sleep 2
  done
  echo "From $ns, $as:"
  # The probe's result is judged from the pod's status, which the kubelet
  # posts itself, wherever it holds the summary (AFK-8516); the log is read
  # once to print it whole. Only where the status lacks the summary is the
  # log read again: a read fails, or comes back empty, while the API server
  # can't reach the pod's node (AFK-5809), so it is read before the pod goes,
  # keeping what the last read said for the line that says nothing was proved.
  READ=
  if grep -q '^fence probe: ' <<< "$MESSAGE"; then
    TRY=1
    PRINT=$(k -n "$ns" logs "$pod" 2>/dev/null) && grep -q '^fence probe: ' <<< "$PRINT" || PRINT=$MESSAGE
    printf '%s\n' "$PRINT" | sed 's/^/  /'
    LOG=$MESSAGE
    echo "  (the probe's last line was read from the pod's status)"
  else
    for TRY in 1 2 3; do
      if LOG=$(k -n "$ns" logs "$pod" 2>"$WORK/logs.err"); then READ="came back empty"; else READ="failed: $(tr '\n' ' ' < "$WORK/logs.err" | sed 's/ *$//')"; fi
      grep -q '^fence probe: ' <<< "$LOG" && break
      [ "$TRY" = 3 ] || sleep "${FENCE_PROBE_LOG_WAIT:-30}"
    done
    printf '%s\n' "$LOG" | sed 's/^/  /'
    grep -q '^fence probe: ' <<< "$LOG" && echo "  (the probe's last line was read from its log, the pod's status holding none)"
  fi
  k -n "$ns" delete pod "$pod" --wait=true >/dev/null
  [ -z "$(k -n "$ns" get pod "$pod" --ignore-not-found -o name)" ] || no "the probe's pod $pod is still in $ns"
  # Only the probe's own last line says it judged the routes.
  WHY=
  if ! grep -q '^fence probe: ' <<< "$LOG"; then
    PHASE="$PHASE, with no result"
    [ -n "$LOG" ] || WHY="; its log was read $TRY times, and the last read $READ"
  fi
  case "$PHASE" in
    Succeeded) ok "every route from $who held, and the probe's pod is gone" ;;
    # The probe's last line names each route that failed by its kind: let
    # through (the fence passed it) or not reached (<they> can't reach it).
    Failed) SUMMARY=$(printf '%s\n' "$LOG" | grep '^fence probe: ' | tail -1)
            case "$SUMMARY" in
              *"Let through: none."*) no "a route from $who didn't hold: nothing was let through, and $they can't reach what the probe names under Not reached above" ;;
              *"Not reached: none") no "a route from $who didn't hold: the fence let through what the probe names under Let through above" ;;
              *) no "routes from $who didn't hold: the fence let through what the probe names under Let through above, and $they can't reach what it names under Not reached" ;;
            esac ;;
    *) no "the probe's pod didn't run to its end (phase '${PHASE:-none}'), so nothing was proved$WHY" ;;
  esac
}

# What a client's workloads reach (AFK-6291), tried from inside: their
# policy's ipBlock reaches the internet, so where the nodes' addresses are
# public, as OVH's are, only denyCidrs or the node fence keeps them from each
# node's kubelet. One pod in one of the cell's workloads namespaces, as a
# workload with no credential, runs fence-probe.mjs with the plan
# fence-probe-pod.py's `workloads` makes from the nodes as they are now:
# every node's kubelet and kube-proxy health ports, at each address, its
# tunnel's too, instance metadata and the gateway's ports give no answer,
# since the gateway's policy admits no workloads namespace (AFK-8542), and
# nor does the agent's webhook port where the cell names its sources
# (network.webhookSources, AFK-10734); the cluster's DNS resolves. Where the
# agent keeps the node fence, the kube API server still answers at its
# port, and the fence's set holds
# every node's addresses as they are after the probe, which may have brought
# a node up. A fence delivery's verify step runs it after `routes`.
check_workloads() {
  WORKLOADS=$(k get ns -l "afk.dev-squad.com/cell=$CELL_NAME,afk.dev-squad.com/purpose=workloads" -o jsonpath='{.items[*].metadata.name}' | awk '{print $1}')
  [ -n "$WORKLOADS" ] || no "$CELL_NAME serves no workloads namespace yet, so no route was probed: nothing is proved until a client's workloads namespace is there"
  WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
  k get ns "$WORKLOADS" -o json > "$WORK/ns.json"
  k -n "$NS" get svc -o json > "$WORK/svc.json"
  k -n "$NS" get deploy afk-cell-agent -o json > "$WORK/agent.json"
  k -n "$NS" get networkpolicy afk-cell-agent -o json > "$WORK/agent-policy.json" || no "the agent's NetworkPolicy afk-cell-agent wasn't read in $NS"
  k get nodes -o json > "$WORK/nodes.json"
  k -n kube-system get svc kube-dns -o json > "$WORK/kube-dns.json"
  k -n default get endpointslices -l kubernetes.io/service-name=kubernetes -o json > "$WORK/kube-ep.json"
  POD="fence-probe-workloads-$(date +%s)"
  NODE_IMAGE=$(sed -n 's/^  node: //p' "$DIR/chart/values.yaml")
  python3 -I "$DIR/fence-probe-pod.py" "$WORK" "$POD" "$CELL_NAME" "$NODE_IMAGE" "$DIR/fence-probe.mjs" workloads > "$WORK/pod.json"
  run_probe "$WORKLOADS" "$POD" "$CELL_NAME's workloads" "as a workload with no credential" workloads
  grep -q '"CELL_NODE_FENCE"' "$WORK/agent.json" || return 0
  # The fence's set, against the nodes as they are now. The agent reads them
  # every 10 s, so a node the probe brought up is given that long.
  for TRY in 1 2 3 4; do
    k get nodes -o json > "$WORK/nodes.json"
    k -n "$NS" get networksets.crd.projectcalico.org afk-cell-nodes -o json > "$WORK/set.json" || no "no node fence set afk-cell-nodes in $NS"
    MISSING=$(python3 -I "$DIR/fence-probe-pod.py" "$WORK" - "$CELL_NAME" - - missing) || no "the node fence's set wasn't read"
    [ -n "$MISSING" ] || { ok "the node fence's set holds every node's addresses"; return 0; }
    [ "$TRY" = 4 ] || sleep "${NODE_FENCE_WAIT:-10}"
  done
  no "the node fence's set lacks $MISSING"
}

# Who reads products/ on the cell's Zot (AFK-6837). The live zot-config
# says whether products/ is still open to anonymous reads: the Security
# standard's cache rule (The fence › Pods, Sandboxes and cells' fences) lets
# only a one-client cell keep that. Where it is shut, each client's workloads
# namespace pulls made-up tags under products/, `Always`, with its zot-pull,
# and only the pull error in the pod's events is judged: "not found" means
# its reader got in, "403 Forbidden" that it was refused, and a 401 that it
# didn't sign in, which is waited out while Zot's sidecar takes the readers
# up. Its own products are those its environments' namespaces name; it must
# be let into one, and refused a slug no client owns and another client's
# product. The pods hold no credential in any container (the kubelet pulls
# with the namespace's zot-pull), print nothing of the error past its
# judgement unless it is none of those, and are deleted however it ends.
check_zot() {
  WORK=$(mktemp -d); PODS=()
  gone() { for p in "${PODS[@]}"; do k -n "${p%%/*}" delete pod "${p#*/}" --ignore-not-found --wait=true >/dev/null 2>&1 || true; done; }
  trap 'gone; rm -rf "$WORK"' EXIT
  k -n "$NS" get configmap zot-config -o jsonpath='{.data.config\.json}' > "$WORK/config.json" || no "no ConfigMap zot-config in $NS, so the cell's Zot wasn't read"
  OPEN=$(python3 -I -c 'import json, sys; r = json.load(open(sys.argv[1]))["http"]["accessControl"]["repositories"]; print("open" if r.get("products/**", {}).get("anonymousPolicy") else "shut")' "$WORK/config.json")
  k get ns -l "afk.dev-squad.com/cell=$CELL_NAME,afk.dev-squad.com/purpose=workloads" \
    -o jsonpath='{range .items[*]}{.metadata.name} {.metadata.labels.afk\.dev-squad\.com/client}{"\n"}{end}' | grep . > "$WORK/clients" || true
  N=$(wc -l < "$WORK/clients")
  [ "$N" -gt 0 ] || no "$CELL_NAME serves no client yet, so no reader was tried: nothing is proved until a client's workloads namespace is there"
  if [ "$OPEN" = open ]; then
    [ "$N" -eq 1 ] || no "$CELL_NAME's Zot still reads products/ anonymously, and the cell serves $N clients: the Security standard's cache rule (The fence › Pods, Sandboxes and cells' fences) lets only a one-client cell do that. Set zot.anonymousProducts false in its values"
    ok "$CELL_NAME's Zot still reads products/ anonymously (zot.anonymousProducts), which its one client may keep: no reader tried"
    return
  fi
  # A switch changes zot-config's checksum, so Zot restarts: pull from the new one.
  k -n "$NS" rollout status deploy/zot --timeout=10m >/dev/null || no "Zot's rollout in $NS didn't finish in 10 minutes"
  k get ns -l "afk.dev-squad.com/cell=$CELL_NAME,afk.dev-squad.com/purpose=environment" \
    -o jsonpath='{range .items[*]}{.metadata.labels.afk\.dev-squad\.com/client} {.metadata.labels.afk\.dev-squad\.com/product}{"\n"}{end}' | grep . | sort -u > "$WORK/products" || true
  STAMP=$(date +%s); PLACE=$(placement)
  # <namespace> <repository:tag> <let-in|refused> <what it is>
  expect() {
    local ns=$1 ref=$2 want=$3 what=$4 pod msg got= until
    until=$(( $(date +%s) + ${ZOT_CHECK_SIGN_IN:-240} ))
    while :; do
      pod="zot-check-$(date +%s)$RANDOM"; PODS+=("$ns/$pod")
      admit "the check's pod $pod" -n "$ns" run "$pod" --restart=Never --image="$CELL_ZOT_HOST/$ref" --image-pull-policy=Always \
        --overrides="{\"spec\":{$PLACE\"automountServiceAccountToken\":false,\"imagePullSecrets\":[{\"name\":\"zot-pull\"}]}}" \
        --command -- /bin/true
      # Ten minutes, so a pool scaled to nothing has a node up in time.
      msg=
      for _ in $(seq 1 120); do
        msg=$(k -n "$ns" get events --field-selector "involvedObject.name=$pod,reason=Failed" -o jsonpath='{range .items[*]}{.message}{"\n"}{end}' | grep '^Failed to pull image' | tail -1 || true)
        [ -n "$msg" ] && break
        [ "$(k -n "$ns" get pod "$pod" -o jsonpath='{.status.phase}')" = Succeeded ] && { msg=pulled; break; }
        sleep "${ZOT_CHECK_WAIT:-5}"
      done
      k -n "$ns" delete pod "$pod" --wait=false >/dev/null
      case "$msg" in
        pulled) got=let-in ;;
        *"403 Forbidden"*) got=refused ;;
        *"401 Unauthorized"*|*"no basic auth credentials"*) got=unsigned ;;
        *": not found") got=let-in ;;
        "") no "$what: from $ns, the pull neither failed nor ran in 10 minutes, so nothing was judged" ;;
        # containerd names the image again inside its text: blank every name on the cell's Zot.
        *) no "$what: from $ns, the pull failed as none of not found, 403 or 401: $(printf '%s' "${msg#*\": }" | sed "s#$CELL_ZOT_HOST/[^\" ]*#<image>#g" | cut -c1-200)" ;;
      esac
      [ "$got" = unsigned ] && [ "$(date +%s)" -lt "$until" ] && { sleep "${ZOT_CHECK_WAIT:-15}"; continue; }
      break
    done
    case "$want/$got" in
      let-in/let-in) echo "  let in: $what" ;;
      refused/refused) echo "  refused: $what" ;;
      */unsigned) no "$what: from $ns, the reader never signed in (401) in ${ZOT_CHECK_SIGN_IN:-240} s" ;;
      let-in/*) no "$what: from $ns, the reader was refused its own product" ;;
      *) no "$what: from $ns, the reader was let in where it should be refused" ;;
    esac
  }
  while read -r ns client; do
    echo "From $ns, with its zot-pull:"
    expect "$ns" "products/zot-check-nobody-$STAMP/zot-check:absent" refused "a products/ slug no client owns"
    own=$(awk -v c="$client" '$1 == c { print $2; exit }' "$WORK/products")
    if [ -n "$own" ]; then
      expect "$ns" "products/$own/zot-check:absent-$STAMP" let-in "its own products/$own/"
    else
      echo "  its let-in went untried: no environment of its client names a product"
    fi
    # Another client's product, named in nothing printed.
    other=$(awk -v c="$client" '$1 == c { mine[$2] = 1; next } { theirs[$2] = 1 } END { for (p in theirs) if (!(p in mine)) { print p; exit } }' "$WORK/products")
    [ -z "$other" ] || expect "$ns" "products/$other/zot-check:absent-$STAMP" refused "another client's product"
  done < "$WORK/clients"
  gone
  for p in "${PODS[@]}"; do
    [ -z "$(k -n "${p%%/*}" get pod "${p#*/}" --ignore-not-found -o name)" ] || no "the check's pod ${p#*/} is still in ${p%%/*}"
  done
  ok "each client's reader on $CELL_NAME's Zot reads only what it owns, and the check's pods are gone"
}

case "$CHECK" in
  joined) check_joined "$@" ;;
  routes) check_routes "$@" ;;
  workloads) check_workloads "$@" ;;
  zot) check_zot "$@" ;;
  pull) check_pull "$@" ;;
  build) check_build "$@" ;;
  secret) check_secret "$@" ;;
  fence) check_fence "$@" ;;
  delivery-refused) check_delivery_refused "$@" ;;
  environment-dns) check_environment_dns "$@" ;;
  *) no "no such check: $CHECK" ;;
esac
