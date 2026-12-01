# Sourced by deploy/hub/install.sh, deploy/cluster-base/install.sh and
# deploy/cell/install.sh (AFK-906, AFK-1174): a hub's chart, its
# cluster-base bundle and each cell's fence change only by delivery,
# through afk's helm target (src/lib/delivery/helm.ts), which runs the
# script at the delivered commit in one of two modes:
#
#   AFK_DELIVERY_MODE=diff   install nothing: print, on stdout and nowhere
#                            else, what the script would install, as blocks
#                              ### afk-release <name> <namespace> <chart> <version|->
#                              <helm template of that release>
#                              ### afk-manifest <client|server-side>
#                              <a manifest kubectl would apply>
#                              ### afk-guard <namespace>   (see refuse_direct)
#                              ### afk-publish <repository>:<tag> <digest> <held|->
#                                (an image the hub's own Zot is to hold:
#                                deploy/hub/publish-release.py, AFK-638)
#                              ### afk-restart <namespace> <Kind/name> <why>
#                                (see restart)
#                              ### afk-remove <namespace|-> <Kind/name|Release/name> <why>
#                                (a removal, destructive: see remove)
#                              ### afk-unfinished <namespace> <Kind/name> <why>
#                                (work an earlier run left undone, which this
#                                run finishes: deploy/hub/pg_grow.py, AFK-9571)
#                              ### afk-grow <namespace> <Kind/name> <detail>; <why>
#                                (a claim the script grows where the release
#                                can't, its detail naming the claim and both
#                                sizes: deploy/hub/openbao_grow.py, AFK-9854)
#                              ### afk-values <namespace> <release> <revision> <keys>
#                                (values a reused release's revision holds
#                                and the script's differ at: see reused)
#                            from which afk computes the change set (kubectl
#                            diff, what a release would drop, chart versions,
#                            what the script removes)
#                              ### afk-check   (the script has a check: see below)
#                              ### afk-down    (this version takes the target
#                                down: see declare_down)
#   AFK_DELIVERY_MODE=apply  install it (the default)
#   AFK_DELIVERY_MODE=check  install nothing: prove what is installed, exiting
#                            non-zero where it doesn't hold. afk's verify step
#                            runs it after the change set reads empty, only
#                            where the diff printed `### afk-check` (declare_check)
#
# Before sourcing, the script defines h (helm) and k (kubectl) on its
# context. Steps that only make sense once installed (waiting on a rollout)
# go under `applying`.

AFK_DELIVERY_MODE="${AFK_DELIVERY_MODE:-apply}"
case "$AFK_DELIVERY_MODE" in
  diff) exec 3>&1 1>&2 ;;   # every other line the script prints goes to stderr
  apply|check) exec 3>&1 ;;
  *) echo "AFK_DELIVERY_MODE is diff, apply or check, not $AFK_DELIVERY_MODE" >&2; exit 2 ;;
esac

applying() { [ "$AFK_DELIVERY_MODE" = apply ]; }
checking() { [ "$AFK_DELIVERY_MODE" = check ]; }

# declare_check: in diff mode, say this script has a check mode (AFK-2495),
# after its last block, so a board that reads no `### afk-check` keeps it
# as a comment in the block before.
declare_check() {
  [ "$AFK_DELIVERY_MODE" = diff ] && printf '### afk-check\n' >&3
  return 0
}

# declare_down: in diff mode, say this version takes the target down
# (AFK-5452), as a hub's take-down does (AFK_HUB_DOWN), after its last block
# as declare_check is. afk then copies no release into the target and takes
# no first-install path, and its verify expects the target's health URL to
# stop answering rather than to answer.
declare_down() {
  [ "$AFK_DELIVERY_MODE" = diff ] && printf '### afk-down\n' >&3
  return 0
}

# release NAME NAMESPACE CHART [--lookup] [helm upgrade args…]
#
# --lookup: the chart reads the cluster with `lookup` (a certificate it makes
# once and keeps), so its diff renders against the cluster (`--dry-run=server`)
# as the upgrade does. Rendered client-side, a lookup finds nothing, and the
# release reads as changed after every install (AFK-1275).
release() {
  local name=$1 ns=$2 chart=$3 version=- args=() up=() prev=
  shift 3
  for a in "$@"; do [ "$a" = --lookup ] || up+=("$a"); done
  if applying; then
    h upgrade --install "$name" "$chart" --namespace "$ns" ${up[@]+"${up[@]}"}
    return
  fi
  for a in "$@"; do
    [ "$prev" = --version ] && version=$a
    prev=$a
    case "$a" in --wait|--create-namespace|--server-side=*|--reset-values|--reset-then-reuse-values|--reuse-values) ;; --lookup) args+=(--dry-run=server) ;; *) args+=("$a") ;; esac
  done
  printf '### afk-release %s %s %s %s\n' "$name" "$ns" "$chart" "$version" >&3
  h template "$name" "$chart" --namespace "$ns" ${args[@]+"${args[@]}"} >&3
  echo >&3
}

# reused NAME NAMESPACE [helm values args…]: a release whose later upgrades
# reuse the values of its revision Helm reuses (the newest deployed, else the
# newest) rather than the script's, as a cell's agent upgrades afk-cell with
# --reset-then-reuse-values (AFK-7602). The args are the -f, --set and
# --set-file the script gives `release` for it. Diff mode compares them with
# that revision's values, each side rendered through one throwaway chart
# that prints only .Values, so Helm reads nulls and types alike on both, and
# where they differ prints, after the release's block as restart's line is,
#   ### afk-values <namespace> <name> <revision> <keys>
# the keys sorted and dotted, a list named by its key, and never a value:
# afk reads it as a line of the change set, so the run applies and records
# the script's values even where every object it renders matches the live
# one. The stored values stay in the caller's $WORK at mode 600, since a
# first install's revision holds its join token.
reused() {
  [ "$AFK_DELIVERY_MODE" = diff ] || return 0
  local name=$1 ns=$2 dir rev keys
  shift 2
  dir="${WORK:?reused keeps the values it reads in WORK, which the script makes}/reused-$name"
  rev=$(h history "$name" --namespace "$ns" --output json 2>/dev/null | python3 -I -c '
import json, sys
revs = json.load(sys.stdin) or []
deployed = [r for r in revs if r.get("status") == "deployed"]
print(max((r["revision"] for r in deployed or revs), default=""))') || rev=""
  [ -n "$rev" ] || return 0
  (
    umask 077
    mkdir -p "$dir/chart/templates"
    printf 'apiVersion: v2\nname: values\nversion: 0.0.0\n' > "$dir/chart/Chart.yaml"
    printf '{{ .Values | toJson }}\n' > "$dir/chart/templates/values.json"
    h get values "$name" --namespace "$ns" --revision "$rev" --output json > "$dir/stored.json"
    # No values at all reads `null`, which Helm won't take as a values file.
    [ "$(tr -d '[:space:]' < "$dir/stored.json")" != null ] || echo '{}' > "$dir/stored.json"
    h template values "$dir/chart" -f "$dir/stored.json" > "$dir/stored.out" 2> "$dir/stored.err" \
      || { echo "the values of $name's revision $rev didn't render through the values chart" >&2; exit 2; }
    h template values "$dir/chart" "$@" > "$dir/given.out" 2> "$dir/given.err" \
      || { echo "the values given $name didn't render through the values chart" >&2; exit 2; }
  )
  keys=$(python3 -I - "$dir/stored.out" "$dir/given.out" <<'PY'
import json, sys
def read(path):
    for line in open(path):
        if line.startswith("{"):
            return json.loads(line)
    sys.exit(f"no values in {path}")
GONE = object()
def differ(a, b, at):
    if a == b:
        return []
    if isinstance(a, dict) and isinstance(b, dict):
        return [k for key in sorted(set(a) | set(b)) for k in differ(a.get(key, GONE), b.get(key, GONE), f"{at}.{key}" if at else str(key))]
    return [at or "."]
keys = differ(read(sys.argv[1]), read(sys.argv[2]), "")
print(",".join(keys[:20]) + (f",and {len(keys) - 20} more" if len(keys) > 20 else ""))
PY
  ) || { echo "the values of $name couldn't be compared with its revision $rev's" >&2; exit 2; }
  [ -z "$keys" ] || printf '### afk-values %s %s %s %s\n' "$ns" "$name" "$rev" "$keys" >&3
}

# manifest [--server-side] < manifests
manifest() {
  if applying; then
    k apply "$@" -f -
    return
  fi
  printf '### afk-manifest %s\n' "$([ "${1:-}" = --server-side ] && echo server-side || echo client)" >&3
  cat >&3
  echo >&3
}

# restart NAMESPACE KIND/NAME WHY…: a rollout restart the run makes once
# it has installed. Diff mode prints `### afk-restart …` instead, after the
# blocks it follows (an older parser reads a `###` line inside a block as a
# YAML comment, but throws on one before the first), and afk adds it to the
# change set as one more line wherever the set has another, since only then
# does the run apply (AFK-3657).
restart() {
  local ns=$1 what=$2
  shift 2
  if applying; then
    k -n "$ns" rollout restart "$what" >/dev/null
    return
  fi
  printf '### afk-restart %s %s %s\n' "$ns" "$what" "$*" >&3
}

# remove NAMESPACE KIND/NAME WHY…: delete a live object this version no
# longer installs (AFK-6204), which no apply would take away. The caller
# names only what it found live. NAMESPACE is `-` for a cluster-scoped
# object, a namespace among them, and `Release/<name>` is a Helm release in
# NAMESPACE, uninstalled (AFK-4994). Diff mode prints `### afk-remove …`
# instead, after the blocks it follows as restart's line does, and afk reads
# it into the change set as a removal, marked destructive. Apply deletes it
# only where the judged delivery lists it in AFK_DELIVERY_REMOVES, one
# `<namespace> <Kind/name>` a line: a board that didn't read the line (whose
# change set showed nothing of it), or a run by hand, removes nothing. It
# waits for each to go, but for a claim, which goes with its namespace or
# once no pod mounts it.
remove() {
  local ns=$1 what=$2
  shift 2
  if applying; then
    if grep -qxF -e "$ns $what" <<< "${AFK_DELIVERY_REMOVES:-}"; then
      case "$ns $what" in
        *" Release/"*) h uninstall "${what#Release/}" --namespace "$ns" --ignore-not-found --wait --timeout 10m ;;
        "- "*) k delete "$what" --ignore-not-found --timeout=15m ;;
        *" PersistentVolumeClaim/"*) k -n "$ns" delete "$what" --ignore-not-found --wait=false ;;
        *) k -n "$ns" delete "$what" --ignore-not-found ;;
      esac
    else
      echo "  $what in $ns: left, since the delivery's judged change set doesn't remove it" >&2
    fi
    return
  fi
  checking && return 0
  printf '### afk-remove %s %s %s\n' "$ns" "$what" "$*" >&3
}

# refuse_direct NAMESPACE: once afk's delivery has evaluated this target, it
# leaves the ConfigMap afk-delivered in NAMESPACE (diff mode names it with
# `### afk-guard <namespace>`), and from then on an apply that afk's delivery
# didn't start (AFK_DELIVERY_ID) is refused. Before that, and for a new
# AFK's first install, the script runs directly.
#
# AFK_SWITCH=1 is the cutover's one exception (AFK-815): while neither the
# M5's board nor the hub's serves, nothing can deliver, so the hub's
# install.sh is the user's own. A script that allows it defines switch_gap,
# which exits 4 unless the gap is open (hub/switch-gap.sh); no other does,
# so every other target refuses it.
refuse_direct() {
  if ! applying; then
    printf '### afk-guard %s\n' "$1" >&3
    return 0
  fi
  [ -n "${AFK_DELIVERY_ID:-}" ] && return 0
  if [ -n "${AFK_SWITCH:-}" ]; then
    if ! declare -F switch_gap >/dev/null; then
      echo "Refused: AFK_SWITCH is for the hub's install.sh in the cutover's gap (AFK-815), and nothing else." >&2
      exit 4
    fi
    switch_gap
    return 0
  fi
  if k -n "$1" get configmap afk-delivered >/dev/null 2>&1; then
    echo "Refused: this is delivered (AFK-906, AFK-1174), so it changes only by delivery." >&2
    echo "Land the change, then deliver its target ($(k -n "$1" get configmap afk-delivered -o jsonpath='{.data.target}')) at that commit; see \"Dev Squad's AFK\"." >&2
    exit 4
  fi
}
