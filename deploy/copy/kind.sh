#!/usr/bin/env bash
#
# A kind copy's install (AFK-6948): in place of afk's charts, one privileged
# pod in namespace kind, running Docker, where the copy's holder runs the
# local sample (deploy/local/up.sh) at this commit by exec. afk runs it in
# its install Job (src/lib/delivery/throwaway-job.ts, copyInstallJob), from
# this commit's tree, as the copy's cluster-admin and reaching nothing but
# the copy's API server, in two phases, as install.sh does:
#
#   AFK_COPY_PHASE=base  the namespace, the holder's reach there, the pod
#                        kind-0 and its disk (kind/pod.yaml's StatefulSet,
#                        at AFK_KIND_MEMORY_GIB and
#                        AFK_KIND_CPUS), and kind, a shasum and the packed
#                        charts into its /work
#   AFK_COPY_PHASE=rest  once afk has copied the commit's images into the
#                        pod's registry and the commit's bundle into
#                        /work: the sample's container (kind/start.sh)
#
# What the Job hands it: KUBECONFIG (context `copy`), AFK_COPY_SOURCES (the
# packed charts and binaries deploy/copy/sources.json and kind/sources.json
# name, and a second commit's beside them where the copy has one, AFK-11586),
# AFK_COPY_IMAGES (the images afk copied in, by name, each tagged at its
# commit's first 12 characters), AFK_COPY_SHA,
# and AFK_COPY_EGRESS, the sandbox's egress appliance, where its apply named one.
# It runs on COPY_TOOLS_IMAGE (bash, kubectl, helm, curl, tar and python3).
# Nothing in the pod is a secret of afk's.
set -euo pipefail

COPY="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$COPY/../.." && pwd)"
STATE="$COPY/.state"
CTX=copy
NS=kind
POD=kind-0
k() { kubectl --context "$CTX" "$@"; }
step() { printf '\n== %s (%s)\n' "$*" "$(date +%H:%M:%S)"; }
in_pod() { k -n "$NS" exec -i "$POD" -c docker -- "$@"; }
# The image built at the copy's own commit, where a second commit's are handed in beside them (AFK-11586): the one tagged at AFK_COPY_SHA.
image() { python3 -I -c 'import json,sys; e={i["name"]: i for i in json.loads(sys.argv[1]) if i["tag"] == sys.argv[4][:12]}[sys.argv[2]]; print(e[sys.argv[3]])' "$AFK_COPY_IMAGES" "$1" "$2" "$AFK_COPY_SHA"; }
# Where the pod doesn't come up: its phase, each container not ready and
# why, and its newest warnings, last in the output afk keeps.
pod_why() {
  echo "✗ $NS/$POD isn't ready:"
  k -n "$NS" get pod "$POD" -o json > "$STATE/why-pod.json" 2>/dev/null || { echo "  no pod"; return; }
  k -n "$NS" get events --field-selector involvedObject.name=$POD,type=Warning -o json > "$STATE/why-events.json" || echo '{"items": []}' > "$STATE/why-events.json"
  python3 -I - "$STATE/why-pod.json" "$STATE/why-events.json" <<'PY' || true
import json, sys
p, events = (json.load(open(a)) for a in sys.argv[1:3])
st = p.get("status", {})
print(f"  on {p['spec'].get('nodeName', 'no node')}: {st.get('phase', 'unknown')}")
for c in st.get("initContainerStatuses", []) + st.get("containerStatuses", []):
    why = c.get("state", {}).get("waiting") or c.get("state", {}).get("terminated")
    if why and not c.get("ready") and why.get("reason") not in (None, "Completed", "PodInitializing"):
        print(f"    {c['name']}: {why.get('reason')}: {(why.get('message') or '').strip()[-300:]}")
for e in sorted(events["items"], key=lambda e: e.get("lastTimestamp") or e.get("eventTime") or "")[-6:]:
    print(f"    {e.get('reason')} x{e.get('count') or 1}: {(e.get('message') or '').strip()[-300:]}")
PY
}

mkdir -p "$STATE"; chmod 700 "$STATE"
: "${AFK_COPY_PHASE:?no phase}" "${AFK_COPY_IMAGES:?no images}" "${AFK_COPY_SHA:?no commit}"

if [ "$AFK_COPY_PHASE" = base ]; then
  step "The kind namespace and its pod"
  MEMORY=${AFK_KIND_MEMORY_GIB:-16} CPUS=${AFK_KIND_CPUS:-6}
  [[ "$MEMORY" =~ ^[0-9]+$ && "$CPUS" =~ ^[0-9]+$ ]] || { echo "✗ the size is whole GiB and CPUs: $MEMORY, $CPUS"; exit 1; }
  k apply -f "$COPY/kind/namespace.yaml" >/dev/null
  k -n "$NS" create configmap kind-scripts --from-file=start="$COPY/kind/start.sh" --from-file=sample="$COPY/kind/sample" --dry-run=client -o yaml | k apply -f - >/dev/null
  sed -e "s|__MEMORY__|${MEMORY}Gi|g" -e "s|__MEMORY_GIB__|$MEMORY|g" -e "s|__CPUS__|$CPUS|g" "$COPY/kind/pod.yaml" > "$STATE/pod.yaml"
  k apply -f "$STATE/pod.yaml" >/dev/null
  # The StatefulSet makes its pod a moment after it is applied, so wait for it to exist before it is Ready.
  for _ in $(seq 60); do k -n "$NS" get pod "$POD" >/dev/null 2>&1 && break; sleep 5; done
  k -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=15m >/dev/null || { pod_why; exit 1; }
  echo "✓ $NS/$POD, its Docker at ${MEMORY} GiB and $CPUS CPUs: $(in_pod docker version -f '{{.Server.Version}}')"

  step "kind and the charts, into the pod"
  # shellcheck source=sources.sh
  . "$COPY/sources.sh"
  IN="$STATE/in"
  unpack_sources "$IN/charts" "$ROOT/deploy/copy/sources.json" "$COPY/kind/sources.json"
  mkdir -p "$IN/bin" "$IN/home"
  KIND_BIN=$(python3 -I -c 'import json,sys; print([s["name"] for s in json.load(open(sys.argv[1])) if s["name"].startswith("kind-")][0])' "$COPY/kind/sources.json")
  mv "$IN/charts/$KIND_BIN" "$IN/bin/kind"
  # deploy/cell/package.sh calls shasum -a 256, which an image without perl lacks.
  printf '#!/bin/sh\n[ "${1:-}" = -a ] && shift 2\nexec sha256sum "$@"\n' > "$IN/bin/shasum"
  chmod 755 "$IN/bin/kind" "$IN/bin/shasum"
  tar -C "$IN" -cf - . | in_pod tar -xf - -C /work
  echo "✓ /work/bin/kind ($KIND_BIN) and $(ls "$IN/charts" | wc -l | tr -d ' ') charts and manifests in /work/charts"
  echo "✓ the pod waits for afk's images and the commit"
  exit 0
fi

step "The sample's container"
HUB="127.0.0.1:443/$(image hub to)@$(image hub digest)"
in_pod /kind/start "$HUB" "$AFK_COPY_SHA" ${AFK_COPY_EGRESS:+"$AFK_COPY_EGRESS"}
cat <<DONE
✓ the kind copy is ready. Its holder runs the local sample by exec:
    kubectl -n $NS exec -i $POD -c docker -- /kind/sample 'deploy/local/up.sh'
DONE
