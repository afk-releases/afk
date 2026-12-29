#!/usr/bin/env bash
#
# What the terraform deliverer and the hub's server may do in the Terraform
# roots' namespaces (AFK-7826), read by `kubectl auth can-i --as` each: the
# check mode of deploy/cluster-base/install.sh runs this as the bundle's
# deliverer after every delivery, one that changed nothing included
# (AFK-10839), so no session impersonates either and no person runs it.
# check.sh's terraform-deliverer part runs it too.
#
# - afk-deliver-terraform holds what terraform-job.ts calls in each of
#   AFK_TERRAFORM_JOB_NAMESPACES and nothing else asked of it (AFK-1938),
#   with the Secret and NetworkPolicy writes a throwaway's full copy makes in
#   each of AFK_THROWAWAY_NAMESPACES (sandbox-egress.yaml, AFK-3161); none
#   of the five reads that reach a pod or a Secret in each of
#   AFK_TERRAFORM_STATE_NAMESPACES, namespaces holding a root's state and
#   nothing else, which hub.env names for this check alone and never for a
#   Role; no Job in each namespace given after the hub directory, which the
#   stale-Role sweep took a Role from (AFK-6204); and nothing elsewhere.
# - The hub's server, afk:afk-hub, makes no pod, execs or attaches to none,
#   mints no token and reads no Secret in any of those namespaces.
# - Each job namespace admits a pod Pod Security's restricted profile admits
#   and refuses a privileged pod and a root one (AFK-2703), by server
#   dry-runs, so nothing is made. The admitted pod is the control: a refusal
#   for another reason (no default service account, a webhook down) fails
#   the check rather than reading as a pass.
# - It prints the RoleBindings in each job and state namespace, with each
#   one's role and subjects, and the NetworkPolicies there, with each one's
#   pod selector and policy types.
#
# It prints every answer, so the delivery's output (list_deliveries
# hub-bundle) is the record, then each wrong case on a line of its own and
# their count last, inside the 40 lines a failed delivery keeps, or the
# pass line.
#
#   deploy/cluster-base/terraform-deliverer-check.sh <hub directory> [namespace the sweep removed from…]
set -euo pipefail

INST="$(cd "${1:?usage: $0 <hub directory> [namespace the sweep removed from…]}" && pwd)"; shift
# shellcheck disable=SC1090
. "$INST/hub.env"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=digests/check-images.sh
. "$DIR/digests/check-images.sh"
CTX="$AFK_KUBE_CONTEXT"
JOBS="${AFK_TERRAFORM_JOB_NAMESPACES:-}"
STATES="${AFK_TERRAFORM_STATE_NAMESPACES:-}"
THROWAWAYS="${AFK_THROWAWAY_NAMESPACES:-}"
REMOVED=("$@")
DELIVERER=system:serviceaccount:afk-deliver-terraform:afk-deliver-terraform
HUB=system:serviceaccount:afk:afk-hub
k() { kubectl --context "$CTX" "$@"; }
ERR=$(mktemp)
trap 'rm -f "$ERR"' EXIT

bad=()
named() { [[ " $2 " == *" $1 "* ]]; }

# answers WHO AS WANT NS QUESTION…: one line, every answer, each wrong one
# kept. AKS's Azure RBAC authorizer appends its own reason to a denial ("no -
# Azure does not have opinion for this user."), so the first word is the answer.
answers() {
  local who=$1 as=$2 want=$3 ns=$4 q answer line=""
  shift 4
  for q in "$@"; do
    # shellcheck disable=SC2086
    answer=$(k auth can-i --as "$as" $q ${ns:+-n "$ns"} 2>"$ERR" || true)
    answer=${answer%% *}
    line="${line:+$line, }$q ${answer:-unanswered}"
    # An answer that is neither, a server unreached among them, never reads as a refusal.
    if [ "$answer" != yes ] && [ "$answer" != no ]; then
      bad+=("${ns:-cluster-wide}: $who unanswered on $q: $(head -1 "$ERR" | cut -c1-200)")
    elif [ "$answer" != "$want" ]; then
      if [ "$want" = yes ]; then bad+=("${ns:-cluster-wide}: $who can't $q"); else bad+=("${ns:-cluster-wide}: $who can $q"); fi
    fi
  done
  echo "  ${ns:-cluster-wide}, $who: $line"
}

# The five that reach a pod or a Secret, which neither identity holds
# outside the deliverer's own Role.
REACH=("create pods" "create pods --subresource=exec" "create pods --subresource=attach"
       "create serviceaccounts --subresource=token" "get secrets")
WANT=("get serviceaccounts/terraform" "get configmaps" "create configmaps" "get jobs.batch" "list jobs.batch"
      "create jobs.batch" "get pods" "list pods" "get pods --subresource=log" "get secrets" "delete secrets")
NEVER=("list secrets" "update secrets" "create pods" "create pods --subresource=exec"
       "create pods --subresource=attach" "create pods --subresource=portforward"
       "create serviceaccounts --subresource=token" "get serviceaccounts/default"
       "create roles.rbac.authorization.k8s.io" "create rolebindings.rbac.authorization.k8s.io" "delete jobs.batch"
       "patch configmaps" "impersonate serviceaccounts" "escalate roles.rbac.authorization.k8s.io"
       "bind roles.rbac.authorization.k8s.io")
# A throwaway's full copy: its kubeconfig's Secret and its one way out (AFK-3161),
# and the sweep of the copies' install maps (AFK-11706).
COPIES=("create secrets" "get networkpolicies.networking.k8s.io" "create networkpolicies.networking.k8s.io"
        "patch networkpolicies.networking.k8s.io" "delete networkpolicies.networking.k8s.io"
        "list configmaps" "delete configmaps")

# dry_run NS NAME ADMIT CONTAINER POD: a server dry-run of a pod with that
# container's and pod's security context, which must be admitted (ADMIT=yes)
# or refused.
dry_run() {
  local ns=$1 name=$2 admit=$3 pod=$4 spec=$5 out
  if out=$(k -n "$ns" create --dry-run=server -f - 2>&1 <<YAML
apiVersion: v1
kind: Pod
metadata: { name: $name }
spec:
$spec
  containers:
    - name: main
      image: $CHECK_BUSYBOX_IMAGE
$pod
YAML
  ); then
    echo "  $ns, $name: admitted"
    [ "$admit" = yes ] || bad+=("$ns: admits $name")
  else
    out=${out%%$'\n'*}
    out=${out#Error from server (Forbidden): error when creating \"STDIN\": }
    out=${out:0:240}
    echo "  $ns, $name: refused ($out)"
    [ "$admit" = no ] || bad+=("$ns: refuses $name, the pod restricted admits: $out")
  fi
}

listed() {
  local ns=$1 out
  if out=$(k -n "$ns" get rolebindings.rbac.authorization.k8s.io \
      -o jsonpath='{range .items[*]}{.metadata.name} → {.roleRef.kind}/{.roleRef.name} for {range .subjects[*]}{.kind}/{.namespace}/{.name} {end}{"\n"}{end}' 2>&1); then
    printf '%s\n' "${out:-(none)}" | sed "s|^|  $ns, RoleBinding |"
  else bad+=("$ns: RoleBindings unread: ${out%%$'\n'*}"); fi
  if out=$(k -n "$ns" get networkpolicies.networking.k8s.io \
      -o jsonpath='{range .items[*]}{.metadata.name} on {.spec.podSelector} {.spec.policyTypes}{"\n"}{end}' 2>&1); then
    printf '%s\n' "${out:-(none)}" | sed "s|^|  $ns, NetworkPolicy |"
  else bad+=("$ns: NetworkPolicies unread: ${out%%$'\n'*}"); fi
}

for ns in $JOBS; do
  if named "$ns" "$THROWAWAYS"; then
    answers afk-deliver-terraform "$DELIVERER" yes "$ns" "${WANT[@]}" "${COPIES[@]}"
    answers afk-deliver-terraform "$DELIVERER" no "$ns" "${NEVER[@]}"
  else
    answers afk-deliver-terraform "$DELIVERER" yes "$ns" "${WANT[@]}"
    answers afk-deliver-terraform "$DELIVERER" no "$ns" "${NEVER[@]}" "${COPIES[@]}"
  fi
  answers afk-hub "$HUB" no "$ns" "${REACH[@]}"
  dry_run "$ns" bundle-check-restricted yes "      securityContext:
        allowPrivilegeEscalation: false
        capabilities: { drop: [ALL] }" "  securityContext:
    runAsNonRoot: true
    runAsUser: 65534
    seccompProfile: { type: RuntimeDefault }"
  dry_run "$ns" bundle-check-privileged no "      securityContext: { privileged: true }" ""
  # Restricted, not just baseline (AFK-2703): a pod that may run as root is refused too.
  dry_run "$ns" bundle-check-root no "" ""
  listed "$ns"
done
for ns in $STATES; do
  answers afk-deliver-terraform "$DELIVERER" no "$ns" "${REACH[@]}" "create jobs.batch"
  answers afk-hub "$HUB" no "$ns" "${REACH[@]}"
  listed "$ns"
done
for ns in ${REMOVED[@]+"${REMOVED[@]}"}; do
  answers afk-deliver-terraform "$DELIVERER" no "$ns" "create jobs.batch" "get secrets" "get configmaps"
done
# Nowhere else: a namespace no list names, and cluster-wide.
answers afk-deliver-terraform "$DELIVERER" no afk-bundle-check "get secrets" "create jobs.batch" "get configmaps"
answers afk-deliver-terraform "$DELIVERER" no "" "create namespaces" "create clusterroles.rbac.authorization.k8s.io" \
  "list secrets -A" "list nodes"

if [ ${#bad[@]} -gt 0 ]; then
  printf '✗ %s\n' "${bad[@]}" >&2
  echo "✗ terraform deliverer: ${#bad[@]} wrong" >&2
  exit 1
elif [ -z "$JOBS" ]; then
  echo "✓ terraform deliverer: hub.env names no AFK_TERRAFORM_JOB_NAMESPACES, so it reaches none"
else
  echo "✓ terraform deliverer: exactly its Role in ${JOBS}, nothing else; privileged and root pods refused there; afk-hub reaches no pod or Secret there${STATES:+ or in ${STATES}}"
fi
