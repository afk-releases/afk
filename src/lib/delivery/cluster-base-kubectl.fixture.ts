/**
 * The body of a stand-in for kubectl, under the shebang its caller writes, as deploy/cluster-base/install.sh and
 * terraform-deliverer-check.sh call it (AFK-7826), for tests that run the
 * real scripts with no cluster. Every call is logged to $FAKE_LOG. It
 * answers:
 * - `auth can-i --as <who> <question>`: yes where `<who> <question>` is a
 *   line of $FAKE_YES, as the API server words it; otherwise no, worded as
 *   AKS's Azure RBAC authorizer words a denial, with its reason after the
 *   word.
 * - a server dry-run: admits the pod named bundle-check-restricted, and
 *   refuses every other as Pod Security does.
 * - the terraform deliverer's live Roles and RoleBindings, by the sweep's
 *   query: $FAKE_LIVE, or a failure where $FAKE_FAIL is set.
 * - RoleBindings and NetworkPolicies in a namespace: one line each.
 * - namespace afk, read with --ignore-not-found: found where $FAKE_HUB_NS
 *   is set, and otherwise nothing, as the API server answers it not found.
 * Anything applied is read and dropped; anything else answers nothing.
 */
export const KUBECTL = `
echo "$*" >> "$FAKE_LOG"
case "$*" in
  *" auth can-i --as "*)
    all="$*"; asked="\${all#*auth can-i --as }"
    if grep -qxF -e "$asked" "$FAKE_YES" 2>/dev/null; then echo yes; exit 0; fi
    echo "no - Azure does not have opinion for this user."; exit 1 ;;
  *" create --dry-run=server -f -"*)
    pod=$(cat)
    case "$pod" in *"name: bundle-check-restricted"*) echo "pod/bundle-check-restricted created (server dry run)"; exit 0 ;; esac
    echo 'Error from server (Forbidden): error when creating "STDIN": pods "x" is forbidden: violates PodSecurity "restricted:latest"' >&2; exit 1 ;;
  *" -f -"*) cat >/dev/null ;;
  *"get roles.rbac.authorization.k8s.io,rolebindings.rbac.authorization.k8s.io -A --field-selector metadata.name=afk-deliver-terraform"*)
    [ -n "$FAKE_FAIL" ] && exit 1
    printf '%s' "$FAKE_LIVE" ;;
  *" get rolebindings.rbac.authorization.k8s.io "*) echo "afk-deliver-terraform → Role/afk-deliver-terraform for ServiceAccount/afk-deliver-terraform/afk-deliver-terraform " ;;
  *" get networkpolicies.networking.k8s.io "*) echo 'deny-all on {} ["Ingress"]' ;;
  *" get namespace afk --ignore-not-found -o name") [ -n "$FAKE_HUB_NS" ] && echo namespace/afk ;;
esac
exit 0
`;

export const DELIVERER = "system:serviceaccount:afk-deliver-terraform:afk-deliver-terraform";

/** What the terraform deliverer's Role answers yes to in a job namespace (terraform-deliverer-role.yaml). */
export const DELIVERER_CAN = [
  "get serviceaccounts/terraform", "get configmaps", "create configmaps", "get jobs.batch", "list jobs.batch",
  "create jobs.batch", "get pods", "list pods", "get pods --subresource=log", "get secrets", "delete secrets",
];

/** What a throwaway's full copy adds to it in a throwaway's namespace (sandbox-egress.yaml). */
export const COPIES_CAN = [
  "create secrets", "get networkpolicies.networking.k8s.io", "create networkpolicies.networking.k8s.io",
  "patch networkpolicies.networking.k8s.io", "delete networkpolicies.networking.k8s.io",
  "list configmaps", "delete configmaps",
];

/** $FAKE_YES's lines for a cluster whose Roles are exactly as a hub.env naming these namespaces makes them. */
export function exactly(jobs: string[], throwaways: string[] = []): string {
  return jobs
    .flatMap((ns) => [...DELIVERER_CAN, ...(throwaways.includes(ns) ? COPIES_CAN : [])].map((q) => `${DELIVERER} ${q} -n ${ns}`))
    .join("\n") + "\n";
}
