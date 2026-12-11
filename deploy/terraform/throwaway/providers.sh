#!/usr/bin/env bash
#
# Writes afk's provider list for throwaway runs (AFK-3162), providers.json
# beside this file: each provider a throwaway root may use, at one version,
# for linux_arm64 and linux_amd64 (the executor takes its own node's, so an
# x86 node runs it too, AFK-13695), with each zip's sha256 taken
# from its publisher's signed SHA256SUMS. Never from a root's lock file: a
# branch writes its lock file, and a provider is code that runs with the
# sandbox runner's token, so the sums come only from a signature this script
# checks against a key pinned here.
#
#   deploy/terraform/throwaway/providers.sh terraform=1.17.3 terraform=1.16.7 hashicorp/azurerm=4.81.0 azure/azapi=2.13.0 ...
#
# `terraform` is Terraform itself, which the executor takes from the mirror
# too, at the version of the image every other root's job runs
# (TERRAFORM_IMAGE). While the list moves Terraform it names the version
# before it too, since the mirror serves what hub-bundle's install last read,
# and the executor runs the newest the mirror serves (AFK-13922).
#
# Run by a person or a Do on its own machine, and the list it writes is
# reviewed and lands like any other change. The sandbox's mirror
# (deploy/cluster-base/sandbox-egress.yaml) serves exactly these zips, and
# afk's executor checks each against this list again before `init`.
set -euo pipefail

# Each publisher's signing key, by full fingerprint. HashiCorp's is the one
# it publishes (hashicorp.com/security); Microsoft's for azure/azapi was read
# from the registry's signing_keys on 29 Oct 2026.
declare -A KEYS=(
  [hashicorp]=C874011F0AB405110D02105534365D9472D7468F
  [azure]=404BCB5E66712DE36720E0C36F0B91BDE98478CF
)

OS=linux
ARCHES=(arm64 amd64)
OUT="$(cd "$(dirname "$0")" && pwd)/providers.json"
[ "$#" -gt 0 ] || { echo "usage: $0 <namespace/type=version>..." >&2; exit 2; }

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
export GNUPGHOME="$WORK/gnupg"
mkdir -m 700 "$GNUPGHOME"

entries=()
pairs=()
for want in "$@"; do for arch in "${ARCHES[@]}"; do pairs+=("$want@$arch"); done; done
for pair in "${pairs[@]}"; do
  want="${pair%@*}"
  ARCH="${pair##*@}"
  addr="${want%%=*}"
  version="${want#*=}"
  if [ "$addr" = terraform ]; then
    # Terraform itself, from HashiCorp's releases, under the same key.
    ns=hashicorp
    fpr="${KEYS[$ns]}"
    filename="terraform_${version}_${OS}_${ARCH}.zip"
    url="https://releases.hashicorp.com/terraform/$version/$filename"
    source=terraform
    curl -fsSL -o "$WORK/sums" "https://releases.hashicorp.com/terraform/$version/terraform_${version}_SHA256SUMS"
    curl -fsSL -o "$WORK/sums.sig" "https://releases.hashicorp.com/terraform/$version/terraform_${version}_SHA256SUMS.sig"
    curl -fsSL -o "$WORK/key.asc" "https://www.hashicorp.com/.well-known/pgp-key.txt"
  else
    ns="${addr%%/*}"
    type="${addr#*/}"
    fpr="${KEYS[$ns]:-}"
    [ -n "$fpr" ] || { echo "$addr: no signing key is pinned for publisher $ns" >&2; exit 1; }
    meta=$(curl -fsS "https://registry.terraform.io/v1/providers/$ns/$type/$version/download/$OS/$ARCH")
    filename=$(jq -r .filename <<<"$meta")
    url=$(jq -r .download_url <<<"$meta")
    source="registry.terraform.io/$addr"
    curl -fsSL -o "$WORK/sums" "$(jq -r .shasums_url <<<"$meta")"
    curl -fsSL -o "$WORK/sums.sig" "$(jq -r .shasums_signature_url <<<"$meta")"
    # The key the registry offers, imported only where its fingerprint is the pinned one.
    jq -r '.signing_keys.gpg_public_keys[].ascii_armor' <<<"$meta" > "$WORK/key.asc"
  fi
  gpg --batch --quiet --import "$WORK/key.asc" 2>/dev/null
  gpg --batch --quiet --with-colons --list-keys "$fpr" >/dev/null 2>&1 || { echo "$addr: the registry's key isn't $fpr" >&2; exit 1; }
  # Signed by the pinned key or one of its subkeys: VALIDSIG's last field is the primary key's fingerprint.
  gpg --batch --quiet --status-fd 1 --verify "$WORK/sums.sig" "$WORK/sums" 2>/dev/null | grep -E "^\[GNUPG:\] VALIDSIG .* $fpr\$" >/dev/null \
    || { echo "$addr $version: SHA256SUMS isn't signed by $fpr" >&2; exit 1; }
  sha=$(awk -v f="$filename" '$2 == f { print $1 }' "$WORK/sums")
  [ -n "$sha" ] || { echo "$addr $version: $filename isn't in its SHA256SUMS" >&2; exit 1; }
  echo "✓ $addr $version $filename $sha"
  entries+=("$(jq -n --arg source "$source" --arg version "$version" --arg os "$OS" --arg arch "$ARCH" \
    --arg filename "$filename" --arg url "$url" --arg sha256 "$sha" '$ARGS.named')")
done

printf '%s\n' "${entries[@]}" | jq -s 'sort_by(.source, .arch)' > "$OUT"
echo "wrote $OUT"
