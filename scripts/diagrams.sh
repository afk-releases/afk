#!/bin/sh
#
# afk's diagrams as code (AFK-2142): each diagram is a D2 source, `<name>.d2`,
# with the SVG D2 renders from it committed beside it as `<name>.svg`, so
# GitHub shows it with no build step.
#
#   scripts/diagrams.sh            render every diagram's SVG from its source
#   scripts/diagrams.sh --check    change nothing; fail where an SVG isn't
#                                  what its source renders, or is missing
#
# The `diagrams` check in .afk/checks.yaml runs --check on every landing. It
# renders in the checks' image, and so must you: D2's output depends on its
# version and its fonts, so the bytes match only where both are the check's.
# Off Linux, this re-runs itself in that image under Docker.
#
# D2 is pinned here, by version and by each release asset's sha256, and
# fetched from its GitHub release into $D2_CACHE (the checks' /cache where it
# is writable). In a cell /cache is the check pod's own emptyDir, so every run
# fetches it again (AFK-5238). The URL names d2lang/d2, where the release
# lives, so github.com answers once before its asset host. A fetch that times
# out, can't connect, breaks off or is answered 408, 429 or 5xx is tried again,
# four tries in all, each held to $D2_FETCH_MAX_TIME seconds (45) and
# $D2_FETCH_GAPS seconds apart (2 4 8), so it gives up within about 3.5
# minutes, inside the check's 5-minute timeout. Then the script exits 75, the
# lander's NETWORK_EXIT, which reads the failure as the network's and runs the
# landing again rather than failing the change. Any other answer, such as a
# 404, fails at once, and so does a proxy's 4xx refusal of the CONNECT (the
# cell gateway's 403 for a host off the allow-list), while its 5xx is tried
# again. $D2_URL stands in for the release's URL in a test; the sha256 check
# still holds whatever it serves. The text is set in Geist, from the static
# TTFs and their licence in scripts/diagrams/fonts/ (Geist v1.8.2): D2 takes
# only .ttf, and design-fonts/ ships in the app's build.
set -eu

D2_VERSION=v0.9.0
D2_SHA256_amd64=5669ddc46b99e942cc96078f4a4e36d5e62103348f4c05179ede27802fdd87a9
D2_SHA256_arm64=ac2c028697199479acb321db1e3d68caee9f2ba492ed73caa3cd13f3829bf913
IMAGE=mcr.microsoft.com/devcontainers/javascript-node:5.2.5-24-trixie@sha256:2015e2c863cb1e608bc0876860dd063cdb9e3d9a02dca63d1c2fce8fad02d088

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

if [ "$(uname -s)" != Linux ]; then
  exec docker run --rm -v "$root":/work -w /work "$IMAGE" sh scripts/diagrams.sh "$@"
fi

mode=render
case "${1:-}" in
  "") ;;
  --check) mode=check ;;
  *) echo "usage: scripts/diagrams.sh [--check]" >&2; exit 2 ;;
esac

case "$(uname -m)" in
  x86_64 | amd64) arch=amd64; sha=$D2_SHA256_amd64 ;;
  aarch64 | arm64) arch=arm64; sha=$D2_SHA256_arm64 ;;
  *) echo "diagrams: no D2 pinned for $(uname -m)" >&2; exit 1 ;;
esac

if [ -z "${D2_CACHE:-}" ]; then
  if mkdir -p /cache/d2 2>/dev/null && [ -w /cache/d2 ]; then D2_CACHE=/cache/d2; else D2_CACHE=${TMPDIR:-/tmp}/d2; fi
fi
d2="$D2_CACHE/d2-$D2_VERSION-$arch/bin/d2"

# fetch <url> <file>: the tries above. curl's own exit and the answer's status
# say whether a failure is one another try could change.
fetch() {
  gaps=${D2_FETCH_GAPS:-2 4 8}
  tries=$(($(echo "$gaps" | wc -w) + 1))
  try=1
  while :; do
    status=0
    codes=$(curl -sSL --connect-timeout 15 --max-time "${D2_FETCH_MAX_TIME:-45}" -o "$2" -w '%{http_code} %{http_connect}' "$1" 2>"$2.err") || status=$?
    code=${codes% *}
    connect=${codes#* }
    last=$(tail -n 1 "$2.err")
    rm -f "$2.err"
    case "$connect" in
      4??) rm -f "$2"; echo "diagrams: couldn't fetch D2 from $1: the proxy refused the CONNECT with $connect" >&2; exit 1 ;;
    esac
    if [ "$status" -eq 0 ]; then
      case "$code" in
        2??) return 0 ;;
        408 | 429 | 5??) last="answered $code" ;;
        *) rm -f "$2"; echo "diagrams: couldn't fetch D2 from $1: answered $code" >&2; exit 1 ;;
      esac
    else
      case "$status" in
        6 | 7 | 18 | 28 | 35 | 52 | 55 | 56) ;;
        *) rm -f "$2"; echo "diagrams: couldn't fetch D2 from $1: $last" >&2; exit 1 ;;
      esac
    fi
    if [ "$try" -ge "$tries" ]; then
      echo "diagrams: couldn't fetch D2 from $1 after $tries tries: $last" >&2
      rm -f "$2"; exit 75
    fi
    gap=$(echo "$gaps" | cut -d' ' -f"$try")
    echo "diagrams: try $try of $tries fetching D2 from $1 failed ($last), trying again in ${gap}s" >&2
    sleep "$gap"
    try=$((try + 1))
  done
}
if [ ! -x "$d2" ]; then
  mkdir -p "$D2_CACHE"
  tarball="$D2_CACHE/d2-$D2_VERSION-linux-$arch.tar.gz"
  fetch "${D2_URL:-https://github.com/d2lang/d2/releases/download/$D2_VERSION/d2-$D2_VERSION-linux-$arch.tar.gz}" "$tarball.part"
  echo "$sha  $tarball.part" | sha256sum -c --quiet
  mkdir -p "$D2_CACHE/unpack.$$"
  tar -xzf "$tarball.part" -C "$D2_CACHE/unpack.$$"
  rm -rf "$D2_CACHE/d2-$D2_VERSION-$arch"
  mv "$D2_CACHE/unpack.$$/d2-$D2_VERSION" "$D2_CACHE/d2-$D2_VERSION-$arch"
  rm -rf "$D2_CACHE/unpack.$$" "$tarball.part"
fi

fonts=scripts/diagrams/fonts
render() {
  "$d2" --layout=elk --elk-nodeNodeBetweenLayers=40 --pad=32 \
    --font-regular="$fonts/Geist-Regular.ttf" --font-italic="$fonts/Geist-Italic.ttf" \
    --font-semibold="$fonts/Geist-Medium.ttf" --font-bold="$fonts/Geist-SemiBold.ttf" \
    "$1" "$2" 2>&1 | grep -v -e '^success:' -e '^info:' >&2 || true
  [ -s "$2" ]
}

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
failed=0
sources=$(find . -path ./node_modules -prune -o -path ./.git -prune -o -name '*.d2' -print | sort)
for src in $sources; do
  svg="${src%.d2}.svg"
  if [ "$mode" = render ]; then
    render "$src" "$svg" || { echo "diagrams: $src didn't render" >&2; failed=1; }
    continue
  fi
  if ! render "$src" "$out/x.svg"; then
    echo "diagrams: $src didn't render" >&2; failed=1
  elif [ ! -f "$svg" ]; then
    echo "diagrams: $svg is missing: run scripts/diagrams.sh and commit it" >&2; failed=1
  elif ! cmp -s "$out/x.svg" "$svg"; then
    echo "diagrams: $svg isn't what $src renders: run scripts/diagrams.sh and commit it" >&2; failed=1
  fi
  rm -f "$out/x.svg"
done
exit $failed
