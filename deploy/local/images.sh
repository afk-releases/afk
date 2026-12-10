#!/usr/bin/env bash
#
# The local sample's images (AFK-1427): afk's hub, its runner, the default
# toolchain, the shell image people's terminals run in (AFK-8591) and the
# cell agent's own image, which the cell's chart runs it from (AFK-7337), built
# from this checkout's HEAD for this machine's own platform alone, or, in a
# checkout of afk-releases/afk, pulled as afk published them (below).
# deploy/local/up.sh runs it twice:
#
#   deploy/local/images.sh        build each into an OCI layout under
#                                 .state/images, and write .state/images.env
#                                 (the hub's and the shell image's digests,
#                                 the runner's and the toolchain's tags) for
#                                 the hub's values, and the agent's image by
#                                 tag and digest for the cell's chart
#   deploy/local/images.sh push   copy them into the hub's Zot, where the
#                                 node pulls the hub's and the shell's and
#                                 the cell's Zot syncs the rest, as on a
#                                 hub on Azure
#
# The builds run in a BuildKit container of their own (builder afk-local),
# which down.sh removes. A commit already built is not built again.
#
# With AFK_LOCAL_IMAGES_FROM=<host:port> (AFK-6948), nothing is built: each
# image is fetched at the commit's tag (its first 12 characters) from that
# registry into the same layout (images-fetch.py), as a kind copy's pod does
# from the images afk's cell built at the commit, and push and images.env
# go on as after a build. The agent's image is built where that registry
# doesn't hand it.
#
# In a checkout of afk-releases/afk (AFK-12421), whose HEAD's Published-from:
# trailer names the afk commit it mirrors (published.sh), nothing is built
# either: the version afk published at that commit is pulled from
# ghcr.io/afk-releases/afk, or the registry and prefix AFK_LOCAL_RELEASES_FROM
# names, its key and every signature checked against the fingerprint this
# checkout's docs/INSTALL.md gives before anything is written
# (images-fetch.py release). The images are tagged with the afk commit, the
# agent's with the tag the release's chart names it by, and images.env names
# the release's own chart package as CHART_TGZ, which up.sh installs. Where
# AFK_LOCAL_IMAGES_FROM is set too, it is the one that holds.
#
# The builder's cache and .state/images share the disk with everything else
# the sample keeps (AFK-10028), so after its builds this keeps the cache to
# AFK_LOCAL_BUILD_CACHE_GIB (20) GiB, dropping what was used longest ago, and
# .state/images to this commit's five layouts.
#
# Each build carries the commit as its org.opencontainers.image.revision
# label (AFK-12381), so a commit's image never shares a digest with an earlier
# commit's, even where every layer comes from the cache. Only the image's
# config changes, so the layers stay shared and Zot dedupes them. The hub's
# Zot keeps each repository's newest five tags by when the digest each names
# was first pushed, and orders tags sharing one digest arbitrarily: without the
# label, an unchanged toolchain's build at each upgrade added one more tag to
# the same digest, and the newest tag could be the one Zot dropped.
#
# Behind the installation's own proxy (AFK-2633), AFK_PROXY, AFK_NO_PROXY and
# AFK_CA_BUNDLE (hub/hub.env says what each is) reach the builds: BuildKit
# pulls base images through the proxy trusting its CA, and each step gets
# the proxy's variables and the CA, as a secret its Dockerfile adds to the
# image's trust. The builder is made again when they change.
set -Eeuo pipefail
# Where a command stops it, the line and the command, since set -e says nothing.
trap 'echo "✗ $(basename "$0"):$LINENO: $BASH_COMMAND" >&2' ERR

LOCAL="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$LOCAL/../.." && pwd)"
STATE="$LOCAL/.state"
OUT="$STATE/images"
CTX=kind-afk-local
COMMIT=$(git -C "$ROOT" rev-parse HEAD)
SHORT=${COMMIT:0:12}
case "$(uname -m)" in arm64|aarch64) PLATFORM=linux/arm64 ;; *) PLATFORM=linux/amd64 ;; esac
# shellcheck source=published.sh
. "$LOCAL/published.sh"
PUBLISHED=
[ -n "${AFK_LOCAL_IMAGES_FROM:-}" ] || PUBLISHED=$(published_from "$ROOT")
# The agent's tag: the commit's, unless a release's chart names another.
AGENT_TAG=$SHORT
CHART_TGZ=
if [ -n "$PUBLISHED" ] && [ "${1:-}" = push ]; then
  # shellcheck disable=SC1091
  . "$OUT/release.env"
  SHORT=$RELEASE_SHORT
fi

if [ "${1:-}" = push ]; then
  for repo in afk/hub afk/runner afk/default afk/shell afk/agent; do
    tag=$SHORT; [ "$repo" = afk/agent ] && tag=$AGENT_TAG
    dir="$OUT/${repo#afk/}-$tag"
    python3 -I "$ROOT/deploy/cell/zot-copy.py" "layout:$dir" afk "$repo" "$tag" "$CTX" | tail -1
  done
  exit 0
fi

mkdir -p "$OUT"
BUILD=(afk/hub afk/runner afk/default afk/shell afk/agent)
if [ -n "$PUBLISHED" ]; then
  BUILD=()
  # The installation's proxy and CA reach the pull, where hub.env names them.
  PULL_ENV=()
  [ -z "${AFK_PROXY:-}" ] || PULL_ENV=("https_proxy=$AFK_PROXY" "no_proxy=${AFK_NO_PROXY:-}")
  env ${PULL_ENV[@]+"${PULL_ENV[@]}"} python3 -I "$LOCAL/images-fetch.py" release "${AFK_LOCAL_RELEASES_FROM:-ghcr.io/afk-releases/afk}" \
    "$PUBLISHED" "$PLATFORM" "$OUT" "$ROOT/docs/INSTALL.md"
  # shellcheck disable=SC1091
  . "$OUT/release.env"
  SHORT=$RELEASE_SHORT
fi
if [ -n "${AFK_LOCAL_IMAGES_FROM:-}" ]; then
  BUILD=()
  for repo in afk/hub afk/runner afk/default afk/shell afk/agent; do
    dir="$OUT/${repo#afk/}-$SHORT"
    [ -f "$dir/index.json" ] && { echo "✓ $repo:$SHORT (fetched before)"; continue; }
    rm -rf "$dir.tmp"
    if [ "$repo" = afk/agent ]; then
      # Not every registry hands it, as a kind copy's is handed only the other four: built here instead.
      python3 -I "$LOCAL/images-fetch.py" "$AFK_LOCAL_IMAGES_FROM" "$repo" "$SHORT" "$PLATFORM" "$dir.tmp" 2>"$STATE/agent-fetch.err" \
        || { echo "  afk/agent:$SHORT isn't handed ($(tail -1 "$STATE/agent-fetch.err")), so it is built"; rm -rf "$dir.tmp"; BUILD=(afk/agent); continue; }
      rm -f "$STATE/agent-fetch.err"
    else
      python3 -I "$LOCAL/images-fetch.py" "$AFK_LOCAL_IMAGES_FROM" "$repo" "$SHORT" "$PLATFORM" "$dir.tmp"
    fi
    mv "$dir.tmp" "$dir"
  done
fi
if [ ${#BUILD[@]} -gt 0 ]; then
  BUILDER=(); STEP=()
  if [ -n "${AFK_PROXY:-}" ]; then
    for v in http_proxy https_proxy no_proxy; do
      val=$AFK_PROXY; [ "$v" = no_proxy ] && val=${AFK_NO_PROXY:-}
      BUILDER+=(--driver-opt "env.$v=$val")
      STEP+=(--build-arg "$v=$val" --build-arg "$(printf '%s' "$v" | tr '[:lower:]' '[:upper:]')=$val")
    done
  fi
  if [ -n "${AFK_CA_BUNDLE:-}" ]; then
    # BuildKit's own pulls trust it per registry, for the registries afk's Dockerfiles pull from.
    { for r in docker.io ghcr.io mcr.microsoft.com; do printf '[registry."%s"]\n  ca = ["%s"]\n' "$r" "$AFK_CA_BUNDLE"; done; } > "$STATE/buildkitd.toml"
    BUILDER+=(--buildkitd-config "$STATE/buildkitd.toml")
    STEP+=(--secret "id=afk-ca,src=$AFK_CA_BUNDLE" \
      --build-arg NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/afk-install.crt \
      --build-arg SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt)
  fi
  # An `if`, not `[ … ] && shasum`: an assignment takes its substitution's exit
  # status, and the `&&` form's is 1 with no bundle, which set -e ends on.
  STAMP="${AFK_PROXY:-}|${AFK_NO_PROXY:-}|$(if [ -n "${AFK_CA_BUNDLE:-}" ]; then shasum -a 256 < "$AFK_CA_BUNDLE" | cut -d' ' -f1; fi)"
  if docker buildx inspect afk-local >/dev/null 2>&1 && [ "$(cat "$STATE/builder.stamp" 2>/dev/null || printf "||")" != "$STAMP" ]; then
    docker buildx rm afk-local >/dev/null
  fi
  if ! docker buildx inspect afk-local >/dev/null 2>&1; then
    docker buildx create --name afk-local --driver docker-container ${BUILDER[@]+"${BUILDER[@]}"} >/dev/null
    printf '%s' "$STAMP" > "$STATE/builder.stamp"
  fi
  SRC="$STATE/src-$SHORT"
  if [ ! -d "$SRC" ]; then
    mkdir -p "$SRC.tmp" && git -C "$ROOT" archive "$COMMIT" | tar -x -C "$SRC.tmp" && mv "$SRC.tmp" "$SRC"
  fi
  for repo in "${BUILD[@]}"; do
    dir="$OUT/${repo#afk/}-$SHORT"
    [ -f "$dir/index.json" ] && { echo "✓ $repo:$SHORT (built before)"; continue; }
    case "$repo" in
      afk/hub) context=.; file=images/hub/Dockerfile; target=(--target hub --build-arg "AFK_BUILD_VERSION=$SHORT" --build-arg "AFK_BUILD_COMMIT=$COMMIT" --build-arg "AFK_APT_DAY=$(date -u +%F)"
        # Next's type check is always left out, as the release train leaves it
        # (cells/release.ts): it now outgrows Node's default heap of about 4 GiB
        # however much room the VM has, and the lander's `types` has checked
        # every commit on main already (AFK-12354).
        --build-arg AFK_BUILD_SKIP_TYPES=1) ;;
      afk/runner) context=.; file=images/runner/Dockerfile; target=() ;;
      afk/default) context=images/default; file=images/default/Dockerfile; target=() ;;
      afk/shell) context=.; file=images/shell/Dockerfile; target=(--build-arg "AFK_APT_DAY=$(date -u +%F)") ;;
      # As the release train builds it (cells/release.ts), from cell-agent/ alone.
      afk/agent) context=cell-agent; file=cell-agent/Dockerfile; target=() ;;
    esac
    rm -rf "$dir.tmp"
    docker buildx build --builder afk-local --platform "$PLATFORM" --provenance=false --sbom=false \
      --label "org.opencontainers.image.revision=$COMMIT" \
      -f "$SRC/$file" ${target[@]+"${target[@]}"} ${STEP[@]+"${STEP[@]}"} \
      --output "type=oci,dest=$dir.tmp,tar=false,name=$repo:$SHORT" "$SRC/$context"
    mv "$dir.tmp" "$dir"
    echo "✓ $repo:$SHORT"
  done
  rm -rf "$SRC"
  # The cache's cap. buildx 0.17 renamed the flag that sets it: --keep-storage
  # before, --max-used-space since.
  CACHE_GIB=${AFK_LOCAL_BUILD_CACHE_GIB:-20}
  [[ "$CACHE_GIB" =~ ^[0-9]+$ ]] || { echo "AFK_LOCAL_BUILD_CACHE_GIB is a whole number of GiB: not $CACHE_GIB" >&2; exit 1; }
  CAP_FLAG=--keep-storage
  docker buildx prune --help 2>/dev/null | grep -e --max-used-space >/dev/null && CAP_FLAG=--max-used-space
  docker buildx prune --builder afk-local --all --force "$CAP_FLAG" "${CACHE_GIB}gb" >/dev/null
  echo "✓ the builder's cache kept to ${CACHE_GIB} GiB"
fi

# Only this commit's layouts stay, and no source tree a run that stopped left:
# a release's, its agent's at its own tag and its chart too.
for dir in "$OUT"/*-* "$STATE"/src-*; do
  [ -e "$dir" ] || continue
  case "$dir" in "$OUT"/*-"$SHORT"|"$OUT/agent-$AGENT_TAG"|"$CHART_TGZ") continue ;; esac
  rm -rf "$dir"
done

# The hub's chart pulls its image and the shell image by digest, and the
# cell's chart the agent's: the manifest each layout's index names.
digest() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["manifests"][0]["digest"])' "$OUT/$1/index.json"; }
HUB_DIGEST=$(digest "hub-$SHORT")
SHELL_DIGEST=$(digest "shell-$SHORT")
cat > "$STATE/images.env" <<ENV
HUB_DIGEST=$HUB_DIGEST
SHELL_DIGEST=$SHELL_DIGEST
RUNNER=afk/runner:$SHORT
TOOLCHAIN=afk/default:$SHORT
AGENT_IMAGE=afk/agent:$AGENT_TAG@$(digest "agent-$AGENT_TAG")
CHART_TGZ=$CHART_TGZ
ENV
