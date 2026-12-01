#!/bin/sh
#
# Installs every provider the Terraform lock files under the given
# directories name into $TF_PLUGIN_CACHE_DIR (AFK-5108), from the lock files
# alone: for each, a configuration of its own requires exactly the versions
# it locks, and init checks each against the lock file's hashes. The
# landing's `terraform-providers` check runs it, keyed on those lock files
# and this script, so in a cell `terraform` finds the cache it fills, and a
# landing whose lock files match a landed run's reuses that run's cache
# rather than installing from the registry. It reads no other file, which
# is what lets its key name only them.
set -eu

: "${TF_PLUGIN_CACHE_DIR:?names the cache to fill}"
mkdir -p "$TF_PLUGIN_CACHE_DIR"
TMP=${TMPDIR:-/tmp}/afk-providers
rm -rf "$TMP"
n=0
for lock in $(find "$@" -name .terraform.lock.hcl | sort); do
  n=$((n + 1))
  dir="$TMP/$n"
  mkdir -p "$dir"
  cp "$lock" "$dir/.terraform.lock.hcl"
  # Each `provider "registry.terraform.io/hashicorp/aws" {` block's `version = "6.70.0"`.
  {
    echo "terraform {"
    echo "  required_providers {"
    awk '
      /^provider "/ { split($2, p, "\""); src = p[2]; sub(/^registry\.terraform\.io\//, "", src); k = split(src, part, "/"); name = part[k] }
      /^[[:space:]]*version[[:space:]]*=/ && src != "" { split($0, v, "\""); print "    " name " = { source = \"" src "\", version = \"" v[2] "\" }"; src = "" }
    ' "$lock"
    echo "  }"
    echo "}"
  } >"$dir/main.tf"
  echo "== $lock"
  TF_DATA_DIR="$dir/.data" terraform -chdir="$dir" init -backend=false -input=false -lockfile=readonly
done
rm -rf "$TMP"
[ "$n" -gt 0 ] || { echo "no .terraform.lock.hcl under $*" >&2; exit 1; }
echo "the providers of $n lock files are in $TF_PLUGIN_CACHE_DIR"
