#!/bin/sh
#
# The AWS modules' and sample's checks (AFK-2144), which the landing's
# `terraform` check runs after the modules' tests, from the repo's root:
#
# - `terraform fmt -check` over the AWS modules and examples/aws;
# - only aws-bootstrap makes IAM: no aws_iam_* resource anywhere else in
#   deploy/terraform/modules or examples, and one aws_iam_role block
#   in all of them, aws-bootstrap's `this`, so that its tests' trust
#   assertions (aws-bootstrap/tests/trust.tftest.hcl) read every role;
# - the sample uses only afk's modules: its roots declare no resource, and
#   every module they reach has a local source;
# - `terraform validate` with no backend over each AWS module and each of the
#   sample's roots, at the providers each one's committed lock file names. A
#   module taking an aliased provider is validated through the root that
#   passes it one.
#
# The sample's roots name afk's modules at ../afk (or ../../afk), as an
# installation's do (AFK-1049), so they are validated from a copy whose afk/
# is this checkout. TF_DATA_DIR and the copy live under $TMPDIR, never in
# the checkout, which the other checks read.
set -eu

ROOT=$(pwd)
MODULES=deploy/terraform/modules
SAMPLE=examples/aws
TMP=${TMPDIR:-/tmp}/afk-check-aws
AWS_MODULES="aws-bootstrap aws-network aws-bedrock-endpoint aws-registries eks-cluster eks-hub eks-cell"
rm -rf "$TMP"
mkdir -p "$TMP"
# A failure marks a file, so one found in a subshell ($(...)) still counts.
bad() {
  echo "FAIL: $*" >&2
  touch "$TMP/failed"
}

echo "== fmt"
for m in $AWS_MODULES; do set -- "$@" "$MODULES/$m"; done
terraform fmt -check -recursive -diff "$@" "$SAMPLE" || bad "terraform fmt: run terraform fmt -recursive on the files above"

# The lines of .tf files under the directories matching a pattern, each as
# file:line. busybox's grep, the image's, has no --include; and a grep that
# fails (status 2) fails the check rather than reading as no match.
tf_lines() {
  pattern=$1
  shift
  set +e
  out=$(grep -rHE "$pattern" "$@")
  status=$?
  set -e
  [ "$status" -le 1 ] || { bad "grep $pattern failed ($status)"; return; }
  printf '%s\n' "$out" | grep '^[^:]*\.tf:' || true
}

echo "== only aws-bootstrap makes IAM"
found=$(tf_lines '^[[:space:]]*resource[[:space:]]+"aws_iam_' "$MODULES" examples | grep -v "^$MODULES/aws-bootstrap/" || true)
[ -z "$found" ] || bad "IAM resources outside aws-bootstrap, which alone makes IAM: $found"
roles=$(tf_lines '^[[:space:]]*resource[[:space:]]+"aws_iam_role"[[:space:]]' "$MODULES" examples)
[ "$(printf '%s\n' "$roles" | grep -c .)" = 1 ] && printf '%s' "$roles" | grep -q "^$MODULES/aws-bootstrap/[^:]*:resource \"aws_iam_role\" \"this\"" ||
  bad "aws-bootstrap's aws_iam_role.this is the one role block, so its trust test reads every role; found: $roles"

echo "== the sample declares no resources"
found=$(tf_lines '^[[:space:]]*(resource|data)[[:space:]]+"' "$SAMPLE")
[ -z "$found" ] || bad "the sample's roots use afk's modules alone, and these declare resources: $found"

cp -R "$SAMPLE" "$TMP/sample"
ln -s "$ROOT" "$TMP/sample/afk"

validate() {
  dir=$1
  name=$2
  echo "== validate $name"
  [ -f "$dir/.terraform.lock.hcl" ] || { bad "$name has no .terraform.lock.hcl"; return; }
  export TF_DATA_DIR="$TMP/data/$name"
  if ! terraform -chdir="$dir" init -backend=false -input=false -lockfile=readonly >"$TMP/init.log" 2>&1; then
    cat "$TMP/init.log" >&2
    bad "$name: init"
    return
  fi
  terraform -chdir="$dir" validate || bad "$name: validate"
  # Every module it reaches is local: afk's own, never a registry's.
  remote=$(grep -o '"Source":"[^"]*"' "$TF_DATA_DIR/modules/modules.json" 2>/dev/null | grep -v '"Source":"\.\{0,2\}/' | grep -v '"Source":""' || true)
  [ -z "$remote" ] || bad "$name reaches a module that isn't afk's own: $remote"
}

# A module that takes an aliased provider (eks-cell's aws.zone) can't be
# validated alone: the sample's root that passes it the provider validates it.
for m in $AWS_MODULES; do
  if grep -q configuration_aliases "$MODULES/$m"/*.tf; then
    echo "== validate $m: through the sample's roots, which pass its aliased providers"
    continue
  fi
  validate "$MODULES/$m" "$m"
done
for r in terraform/bootstrap/hub terraform/bootstrap/cell terraform/hub terraform/cell; do
  validate "$TMP/sample/$r" "sample/$r"
done

if [ -e "$TMP/failed" ]; then
  rm -rf "$TMP"
  exit 1
fi
rm -rf "$TMP"
echo "AWS modules and sample: fmt, IAM, sources and validate all hold"
