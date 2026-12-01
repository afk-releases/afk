#!/bin/sh
# Serve this checkout as a production build (AFK-1235): a Do's own scratch
# server, or the dev server.
#
#   AFK_HOME=<scratch home> sh scripts/serve.sh <port>    build if need be, then serve
#   AFK_HOME=<scratch home> sh scripts/serve.sh build     build if need be, and stop
#
# Never `next dev`. Under it, Turbopack's native heap ran away once a server had
# served its pages and then an API route (1.8 → 19.5 GB in 48 seconds), and
# twice took the M5 down. A production server has no Turbopack and holds well
# under a gigabyte.
#
# A build is `next build` in this checkout, then
# its standalone output, static chunks and public files cloned (APFS, so it
# costs no disk) into $AFK_HOME/builds/<commit>, which the server runs from.
# So a later build into .next never touches the one serving. A commit
# already built is served as it is; uncommitted changes build afresh every
# time. The newest three builds are kept. `next build` waits for the host's
# build lock (scripts/build-lock.sh, AFK-3372), so only one runs on the host
# at a time.
#
# Its baked version is `tier-<commit>`: a bare sha is a release's, and a dev
# server runs no release.
set -eu
cd "$(dirname "$0")/.."

: "${AFK_HOME:?serve.sh needs AFK_HOME: a scratch home of your own}"
if [ "$AFK_HOME" = "$HOME/.afk" ] || [ "$AFK_HOME" = "$HOME/.afk/" ]; then
  echo "serve: AFK_HOME is the real board's home; give it one of its own" >&2
  exit 1
fi
MODE="${1:?serve.sh build | <port>}"

BUILDS="$AFK_HOME/builds"
mkdir -p "$BUILDS"
SHA="$(git rev-parse HEAD)"
SHORT="$(git rev-parse --short HEAD)"
KEY="$SHA"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  KEY="$SHA-wip-$(date +%s)"
fi
BUILD="$BUILDS/$KEY"

# One build at a time per home: a landing's prepare and a start can meet.
# The lock is a pid lock (build-lock.sh), so a build killed midway doesn't hold it.
LOCK="$BUILDS/.lock"
HELD_MINE=""
# One `next build` at a time on the host, whoever's (AFK-3372).
. "$(pwd)/scripts/build-lock.sh"
# Each released only where this process holds it, so a home with a space
# releases only the lock it names (AFK-3132).
release_held() {
  [ -z "$HELD_MINE" ] || pid_lock_release "$HELD_MINE"
  release_build_lock
}
trap 'release_held' EXIT
trap 'release_held; exit 1' INT TERM
take_lock() { # <lock> <whose build>
  waited=0
  while ! pid_lock_take "$1"; do
    if [ "$waited" = 0 ]; then
      owner="$(readlink "$1" 2>/dev/null || cat "$1/pid" 2>/dev/null || true)"
      echo "serve: waiting for $2 under way (pid ${owner:-?})"
    fi
    waited=1
    sleep 2
  done
}

build() {
  if [ -f "$BUILD/server.js" ]; then
    echo "serve: $SHORT is built ($BUILD)"
    return
  fi
  take_lock "$LOCK" "the build"
  HELD_MINE="$LOCK"
  if [ -f "$BUILD/server.js" ]; then
    echo "serve: $SHORT is built ($BUILD)"
    return
  fi
  started=$(date +%s)
  PARTIAL="$BUILDS/.partial-$$"
  echo "• building $SHORT"
  # A `next dev` run leaves route types in .next/dev/types, which tsconfig
  # includes and `next build` never rewrites, so a route deleted since fails
  # the build's type check (AFK-1139's landing, on the shared checkout's
  # 18 Oct leftovers). `next dev` makes them again when it next runs.
  rm -rf .next/dev/types
  # The host's build lock, waited for up to its bound (build-lock.sh).
  take_build_lock "the build of $SHORT"
  # Page-data collection imports the store, and opens it only where a page
  # sends it a statement (AFK-4381), so give it an empty one in memory, and
  # none of the server's own environment. Nor its
  # own type check (AFK-3133): a Do's proof runs `pnpm typecheck`. Through
  # build-carries.mjs, as `pnpm build` is, which fails a build that traces
  # more than next.config.ts names (AFK-3758).
  env -u PORT -u NODE_ENV HARNESS_DB="pglite:" AFK_BUILD_VERSION="tier-$SHORT" AFK_BUILD_SKIP_TYPES=1 NEXT_TELEMETRY_DISABLED=1 node scripts/build-carries.mjs npx next build
  rm -rf "$PARTIAL"
  mkdir -p "$PARTIAL/.next"
  # A Mac's cp clones (-c), so the copy costs no disk; GNU cp has no -c.
  CLONE=""
  [ "$(uname -s)" = Darwin ] && CLONE=c
  cp -R$CLONE .next/standalone/. "$PARTIAL/"
  cp -R$CLONE .next/static "$PARTIAL/.next/static"
  cp -R$CLONE public "$PARTIAL/public"
  # Held until the build is copied out of .next, which the next build rewrites.
  release_build_lock
  echo "• built $SHORT in $(( $(date +%s) - started ))s"
  rm -rf "$BUILD"
  mv "$PARTIAL" "$BUILD"
  # Keep the newest three: the one just built and the one still serving.
  # shellcheck disable=SC2012
  ls -1t "$BUILDS" | tail -n +4 | while read -r old; do rm -rf "${BUILDS:?}/$old"; done
  pid_lock_release "$LOCK"
  HELD_MINE=""
}

# A caller that installed already says so.
[ "${AFK_SERVE_INSTALLED:-}" = 1 ] || pnpm install --frozen-lockfile --prefer-offline
build
[ "$MODE" = build ] && exit 0

# The server runs from the build, so a PGlite directory named relative to
# the checkout would be a new empty one per build: pin it to the checkout.
# Where none is named the board is kept in the home (`pglite:$AFK_HOME/board`),
# so it survives a rebuild; PGlite holds that directory in this one process,
# so nothing else may open it while the server runs.
case "${HARNESS_DB:-}" in
  "") HARNESS_DB="pglite:$AFK_HOME/board" ;;
  pglite: | pglite:/* | postgres://* | postgresql://*) ;;
  pglite:*) HARNESS_DB="pglite:$(pwd)/${HARNESS_DB#pglite:}" ;;
  *)
    echo "serve: HARNESS_DB is a postgres:// URL or pglite:[dir], not $HARNESS_DB" >&2
    exit 1
    ;;
esac
export HARNESS_DB
# The accessibility clock's reader runs from this checkout, in a process of
# its own beside the server (AFK-9229), which the build can't carry.
export AFK_A11Y_READER="$(pwd)/scripts/a11y-read.mts"
cd "$BUILD"
PORT="$MODE"
HOSTNAME=127.0.0.1
# A production server takes the deployed instance's side ports (2352, 2354)
# unless told otherwise, and those are the real board's: ephemeral here
# unless the caller fixed them.
AFK_PTY_PORT="${AFK_PTY_PORT:-0}"
AFK_DESIGN_PORT="${AFK_DESIGN_PORT:-0}"
export PORT HOSTNAME AFK_PTY_PORT AFK_DESIGN_PORT
echo "serve: $SHORT on http://127.0.0.1:$PORT"
exec node server.js
