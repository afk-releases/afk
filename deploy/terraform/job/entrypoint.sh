#!/bin/sh
#
# afk's Terraform job executor (AFK-2016): the one entrypoint every
# terraform-job root runs, whoever's installation it is. afk's terraform-job
# target (src/lib/delivery/terraform-job.ts) packs this file from the build
# it runs itself, so the `AFK-CHANGES:` line printed here is always the line
# that build parses, beside the root's commit, and starts it in the Job that
# file builds. A root changes only by delivery (AFK-906): save to evaluate,
# apply-saved to execute exactly what was judged, and plan to verify.
#
#   MODE             plan        plan, check, print
#                    save        plan, check, and keep the plan in the Secret
#                                AFK_PLAN_SECRET, in this namespace
#                    apply-saved apply exactly the plan in /plan/tfplan (that
#                                Secret, mounted); Terraform refuses it if the
#                                state has moved since
#   AFK_ROOT         the root's directory under /work (AFK_WORK, in a test)
#   AFK_TARGET       the delivery target, for what this prints
#   AFK_COMMIT       the commit the root came from
#   AFK_TREE         the root's tree hash at that commit
#   AFK_SOURCE       the commit of afk whose modules sit beside it, or none
#   AFK_PLAN_SECRET  save and apply-saved: the plan's Secret
#   AFK_PLAN_DIR     where that Secret is mounted (/plan; elsewhere, in a test)
#   AFK_SA_DIR       the service account's token directory (its mount; elsewhere, in a test)
#   AFK_EXPECTED     the target's pinned list of changes, a file in the root
#                    (AFK-7276), or unset for none: save keeps a plan that
#                    changes anything only where its changes match the file,
#                    and apply-saved holds the saved plan to it again before
#                    applying, both by expected-changes.sh beside this file
#
# The root's own job/spec.json says the rest:
#
#   credential  how Terraform reaches its cloud, by kind:
#               azure-workload-identity  the workload identity webhook's
#                                        client, tenant and token file
#               gcp-external-account     the pod's projected token, traded at
#                                        Google's STS for `serviceAccount`,
#                                        under `audience`
#               aws-web-identity         the pod's projected token, for STS's
#                                        AssumeRoleWithWebIdentity as `roleArn`
#               env-secret               the provider's own variables, from
#                                        the Secret `secret` (the Job's envFrom)
#   protect     resource types no plan here may delete or replace
#   burst       the burst node pools, by address with no instance key
#               (AFK-1961): only their maximum moves without the user
#   place       where an apply may run (AFK-1810): read by the adapter, which
#               places apply-saved on a pool its plan neither rolls nor makes
#
# Every planning mode prints one line `AFK-CHANGES: [...]`, the delivery's
# change set: each resource change's address, type, actions and the names of
# the attributes it changes, never a value (a plan's JSON holds the sensitive
# ones in the clear). `recomputed` names those of them whose value only the
# apply knows (AFK-1075): Terraform may recompute one to what it already is.
# `burst` says whether it is one of the burst pools (AFK-1961). `pools`, on a
# node pool or a cluster, names the pools the change touches, its temporary
# rotation pool's included (AFK-1810): the one value printed, since a pool's
# name is no secret and the adapter keeps the apply off every pool it rolls.
# An EKS node group's `scaling_config` is named by what in it changes
# (`scaling_config.max_size`), since its maximum alone moves without the user.
# So is an AKS cluster's `default_node_pool` (`default_node_pool.node_count`),
# changed or recomputed (AFK-8052). `rises`, on an update, names each of a
# fixed list of pool counts (an AKS cluster's `default_node_pool.node_count`;
# a separate pool's node, minimum and maximum counts, AFK-8107) where the plan
# knows both values and the new one is higher: fixed names, never a comparison
# of whatever changes, so no other value's direction reaches the line. A rise
# adds a node and rolls none, so the adapter may still run the apply on that
# pool.
#
# apply-saved prints one line `AFK-OUTPUTS: [...]` after the apply: each of
# the root's outputs by name, with its value unless it is sensitive.
set -eu

echo "afk-terraform job: target=$AFK_TARGET mode=$MODE commit=$AFK_COMMIT $AFK_ROOT tree=$AFK_TREE afk=${AFK_SOURCE:-none}"
case "$MODE" in
  plan|save|apply-saved) ;;
  *) echo "unknown MODE $MODE: a root changes only by delivery" >&2; exit 2 ;;
esac

# jq and curl, as the Job's own non-root user (AFK-2703): Alpine's packages,
# checked against the image's own keys, into a root of their own under the
# work directory, since the image's is root's. Only those two go on PATH,
# each through a wrapper naming that root's libraries.
TOOLS="${AFK_WORK:-/work}/.tools"
mkdir -p "$TOOLS/bin" ${HOME:+"$HOME"} ${TF_PLUGIN_CACHE_DIR:+"$TF_PLUGIN_CACHE_DIR"}
apk add --quiet --no-cache --no-scripts --usermode --initdb --root "$TOOLS" \
  --keys-dir /etc/apk/keys --repositories-file /etc/apk/repositories jq curl >/dev/null
for t in jq curl; do
  # One apk didn't install, as under a test's stand-in apk, is left to PATH.
  [ -x "$TOOLS/usr/bin/$t" ] || continue
  printf '#!/bin/sh\nLD_LIBRARY_PATH=%s/usr/lib:%s/lib exec %s/usr/bin/%s "$@"\n' "$TOOLS" "$TOOLS" "$TOOLS" "$t" > "$TOOLS/bin/$t"
  chmod +x "$TOOLS/bin/$t"
done
export PATH="$TOOLS/bin:$PATH"
T=$(mktemp -d)
CHECK="$(cd "$(dirname "$0")" && pwd)/expected-changes.sh"

cd "${AFK_WORK:-/work}/$AFK_ROOT"
SPEC=job/spec.json
[ -s "$SPEC" ] || { echo "$AFK_ROOT has no $SPEC, which says how its job reaches its cloud." >&2; exit 2; }

case "$(jq -r '.credential.kind' "$SPEC")" in
  azure-workload-identity)
    # The webhook hands the pod its client, tenant and token file;
    # Terraform's providers and backend read them under these names.
    export ARM_USE_OIDC=true
    export ARM_OIDC_TOKEN_FILE_PATH="$AZURE_FEDERATED_TOKEN_FILE"
    export ARM_CLIENT_ID="$AZURE_CLIENT_ID"
    export ARM_TENANT_ID="$AZURE_TENANT_ID"
    ;;
  gcp-external-account)
    # Not a secret: where the token is, and whom to trade it for.
    jq --arg token /var/run/secrets/gcp/token \
      '{type: "external_account", audience: .credential.audience,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        token_url: "https://sts.googleapis.com/v1/token",
        service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/\(.credential.serviceAccount):generateAccessToken",
        credential_source: {file: $token, format: {type: "text"}}}' "$SPEC" > "$T/gcp-credential.json"
    export GOOGLE_APPLICATION_CREDENTIALS="$T/gcp-credential.json"
    ;;
  aws-web-identity)
    # Not a secret: the role, and where the token is. Terraform's AWS provider
    # and S3 backend trade it at STS themselves; CloudTrail names the target.
    export AWS_ROLE_ARN="$(jq -r '.credential.roleArn' "$SPEC")"
    export AWS_WEB_IDENTITY_TOKEN_FILE=/var/run/secrets/aws/token
    export AWS_ROLE_SESSION_NAME="$(printf 'afk-%s' "$AFK_TARGET" | tr -c 'A-Za-z0-9+=,.@_-' '-' | cut -c1-64)"
    ;;
  env-secret) ;;
  *) echo "$SPEC names no credential kind this executor knows." >&2; exit 2 ;;
esac
export TF_IN_AUTOMATION=1 TF_INPUT=0

terraform init -lockfile=readonly -no-color

if [ "$MODE" = apply-saved ]; then
  PLAN="${AFK_PLAN_DIR:-/plan}/tfplan"
  [ -s "$PLAN" ] || { echo "No saved plan in Secret $AFK_PLAN_SECRET: deliver again." >&2; exit 5; }
  # The plan judged against the pinned list is the one applied, and is held to it again first (AFK-7276).
  if [ -n "${AFK_EXPECTED:-}" ]; then
    terraform show -json "$PLAN" > "$T/saved.json"
    sh "$CHECK" "$T/saved.json" "$AFK_EXPECTED"
  fi
  terraform apply -no-color "$PLAN"
  echo "Applied the saved plan $AFK_PLAN_SECRET of commit $AFK_COMMIT ($AFK_ROOT tree $AFK_TREE)."
  # The root's outputs (AFK-3632), for the delivery's record: a sensitive
  # one by name alone, its value dropped here so it never reaches this log.
  if terraform output -json -no-color > "$T/outputs.json" 2>/dev/null &&
    jq -c '[to_entries[] | {name: .key} + (if .value.sensitive then {sensitive: true} else {value: .value.value} end)]' "$T/outputs.json" > "$T/outputs.line" 2>/dev/null; then
    echo "AFK-OUTPUTS: $(cat "$T/outputs.line")"
  else
    echo "afk-terraform job: the root's outputs could not be read after the apply."
  fi
  exit 0
fi

set +e
terraform plan -no-color -detailed-exitcode -out="$T/plan"
code=$?
set -e
[ "$code" = 1 ] && exit 1

terraform show -json "$T/plan" > "$T/plan.json"

# Refused here, beside prevent_destroy: a plan that deletes or replaces a
# resource of a type the spec protects, and a plan that deletes everything
# this root manages, unless the spec marks the root disposable: up only for a
# proof, and taken down by delivery (AFK-2146).
protected=$(jq -r --slurpfile spec "$SPEC" '
  ($spec[0].protect // []) as $types
  | .resource_changes[]?
  | select(.change.actions | index("delete"))
  | select(.type | IN($types[]))
  | .address' "$T/plan.json")
if [ -n "$protected" ]; then
  echo "REFUSED: this plan destroys or replaces $protected. That is the user's." >&2
  exit 3
fi
managed=$(jq '[.prior_state.values.root_module | .. | objects | select(has("mode")) | select(.mode == "managed")] | length' "$T/plan.json")
deleted=$(jq '[.resource_changes[]? | select(.change.actions == ["delete"])] | length' "$T/plan.json")
disposable=$(jq -r '.disposable // false' "$SPEC")
if [ "$disposable" != true ] && [ "$managed" -gt 0 ] && [ "$deleted" -ge "$managed" ]; then
  echo "REFUSED: this plan deletes all $managed resources this root manages." >&2
  exit 3
fi

# The change set: names only, never values. Every node pool the spec doesn't
# list as burst is always-on. A clean import is a no-op with `importing`
# (AFK-9308): kept, so a plan of imports alone is judged and applied, and
# every import carries its id.
printf 'AFK-CHANGES: '
jq -c --slurpfile spec "$SPEC" '
  def diff($x; $y): [($x | keys[]), ($y | keys[])] | unique | map(select(. as $k | $x[$k] != $y[$k]));
  def scaling($t; $x; $y):
    if $t == "aws_eks_node_group" then map(if . == "scaling_config"
      then diff(($x.scaling_config // [])[0] // {}; ($y.scaling_config // [])[0] // {}) as $s
        | if ($s | length) > 0 then $s[] | "scaling_config." + . else "scaling_config" end
      else . end)
    elif $t == "azurerm_kubernetes_cluster" then map(if . == "default_node_pool"
      then diff(($x.default_node_pool // [])[0] // {}; ($y.default_node_pool // [])[0] // {}) as $s
        | if ($s | length) > 0 then $s[] | "default_node_pool." + . else "default_node_pool" end
      else . end) else . end;
  def unknown($v): $v // false | [..] | any(. == true);
  def recomputed($t; $u):
    if $t == "azurerm_kubernetes_cluster" then map(if . == "default_node_pool" and (($u.default_node_pool | type) == "array")
      then (($u.default_node_pool[0] // {}) | if type == "object" then [to_entries[] | select(.value | unknown(.)) | "default_node_pool." + .key] else [] end) as $s
        | if ($s | length) > 0 then $s[] else "default_node_pool" end
      else . end) else . end;
  def at($v; $p): $v | try getpath($p) catch null;
  # Unknown where the value or anything above it is: a path that runs into
  # something other than an object or array reads as unknown, failing closed.
  def unknownAt($u; $p): [range(0; $p | length) as $i | $u | try getpath($p[:$i]) catch true]
    | any(. == true) or ($u | try getpath($p) catch true | unknown(.));
  def counts($t): {
      azurerm_kubernetes_cluster: [["default_node_pool", 0, "node_count"]],
      azurerm_kubernetes_cluster_node_pool: [["node_count"], ["min_count"], ["max_count"]],
      ovh_cloud_project_kube_nodepool: [["desired_nodes"], ["min_nodes"], ["max_nodes"]],
      aws_eks_node_group: [["scaling_config", 0, "desired_size"], ["scaling_config", 0, "min_size"], ["scaling_config", 0, "max_size"]]
    }[$t] // [];
  def rises($c; $x; $y; $u):
    if $c.change.actions == ["update"] then [counts($c.type)[]
      | select(. as $p | (at($x; $p) | type) == "number" and (at($y; $p) | type) == "number"
        and (unknownAt($u; $p) | not)
        and at($y; $p) > at($x; $p))
      | map(strings) | join(".")] else [] end;
  ($spec[0].burst // []) as $burst | [.resource_changes[]?
  | select((.change.actions != ["no-op"] or .change.importing) and .change.actions != ["read"])
  | . as $c
  | ($c.change.before // {}) as $b | ($c.change.after // {}) as $a | ($c.change.after_unknown // {}) as $u
  | ([($b | keys[]), ($a | keys[]), ($u | keys[])] | unique | map(select(. as $k | $u[$k] | unknown(.))) | recomputed($c.type; $u)) as $r
  | { address: $c.address, type: $c.type, actions: $c.change.actions,
      changed: ((diff($b; $a) | scaling($c.type; $b; $a)) + $r | unique),
      recomputed: $r,
      burst: ($c.address | gsub("\\[[^\\]]*\\]"; "") | IN($burst[])) }
    + (if $c.change.importing then {importing: {id: ($c.change.importing.id // "")}} else {} end)
    + (rises($c; $b; $a; $u) | if length > 0 then {rises: .} else {} end)
    + ([if ($c.type | test("kubernetes_cluster$")) then ($b, $a | (.default_node_pool // [])[])
        elif ($c.type | test("node_?pool$|node_group$")) then ($b, $a) else empty end
      | (.name?, .temporary_name_for_rotation?, .node_group_name?) | strings | select(. != "")] | unique
      | if length > 0 then {pools: .} else {} end)]' "$T/plan.json"

if [ "$code" = 0 ]; then
  echo "No changes: the cloud matches commit $AFK_COMMIT."
  exit 0
fi
if [ "$MODE" = plan ]; then
  echo "Plan only: deliver $AFK_TARGET at $AFK_COMMIT to apply it."
  exit 0
fi

# save: a plan that changes anything is kept only where its changes match the
# target's pinned list (AFK-7276); a mismatch exits 7 having saved nothing.
[ -z "${AFK_EXPECTED:-}" ] || sh "$CHECK" "$T/plan.json" "$AFK_EXPECTED"

# save: the plan, which holds secret values, goes into a Secret in this
# namespace and nowhere else, for apply-saved to mount.
SA=${AFK_SA_DIR:-/var/run/secrets/kubernetes.io/serviceaccount}
NS=$(cat "$SA/namespace")
size=$(wc -c < "$T/plan")
if [ "$size" -gt 700000 ]; then
  echo "The saved plan is $size bytes, past what a Secret holds: split the change." >&2
  exit 6
fi
base64 "$T/plan" | tr -d '\n' > "$T/plan.b64"
jq -n --arg name "$AFK_PLAN_SECRET" --arg commit "$AFK_COMMIT" --arg tree "$AFK_TREE" --rawfile plan "$T/plan.b64" \
  '{apiVersion: "v1", kind: "Secret", type: "Opaque",
    metadata: {name: $name, labels: {"afk.dev/saved-plan": "true", "afk.dev/commit": $commit, "afk.dev/tree": $tree}},
    data: {tfplan: $plan}}' > "$T/secret.json"
curl -sS --fail-with-body -o /dev/null --cacert "$SA/ca.crt" \
  -H "Authorization: Bearer $(cat "$SA/token")" -H "Content-Type: application/json" \
  -X POST "https://kubernetes.default.svc/api/v1/namespaces/$NS/secrets" --data-binary @"$T/secret.json"
rm -rf "$T"
echo "Saved the plan as Secret $NS/$AFK_PLAN_SECRET."
