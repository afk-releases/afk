#!/bin/sh
# afk served for its own end-to-end test (AFK-1848): a production build of
# this checkout, on a fresh PGlite board seeded by e2e/seed.mts, whose
# sessions run on a scripted Claude account, so nothing reaches a model.
# Playwright's webServer runs it (e2e/playwright.config.ts).
#
#   E2E_HOME=<empty dir> sh e2e/serve.sh <port>
#
# It needs no git, since a lander check's /work is a tree with no .git, and
# nothing of the Mac's: the board, the home and every workspace are under
# E2E_HOME. E2E_REUSE_BUILD=1 serves the last build in .next/standalone
# rather than building again, for a run by hand after the first.
# E2E_BUNDLER=turbopack builds as afk ships (images/hub's `pnpm build`)
# rather than under webpack. It needs more memory than a webpack build: at
# 8g a replay's copy built with it froze its pod (AFK-4890), so a replay of
# afk's journeys (.afk/journeys.yaml's copy:, AFK-3703) builds under webpack.
# E2E_SERVE_WITHIN=<s> reads the copy as it starts and stops it where afk
# doesn't answer within that many seconds (e2e/copy-watch.sh, AFK-4890).
# E2E_SEED=tier seeds the tier's board (scripts/seed-tier.mts, at full size)
# in place of the journeys' own, for the accessibility check's read of an
# install, which reads a thing of every kind (AFK-4511).
set -eu
cd "$(dirname "$0")/.."

: "${E2E_HOME:?e2e/serve.sh needs E2E_HOME, an empty directory of its own}"
PORT_OF_E2E="${1:?e2e/serve.sh <port>}"
BUILD="$(pwd)/.next/standalone"

# The build and the seed run in the background under `wait`, since sh runs
# a trap only once its foreground child ends: so a TERM stops them at once.
# Where the readings are on and setsid is, each runs as a process group of
# its own, so a stop ends every process under it too (AFK-4890); otherwise
# it stays in serve.sh's, so whoever stops serve.sh's group stops it.
child=""
child_group=""
in_background() {
  if [ -n "${E2E_SERVE_WITHIN:-}" ] && command -v setsid >/dev/null 2>&1; then setsid "$@" & child_group=1; else "$@" & child_group=""; fi
  child=$!
  wait "$child" || { bg_code=$?; child=""; return "$bg_code"; }
  child=""
}
stop_child() {
  [ -n "$child" ] || return 0
  if [ -n "$child_group" ]; then kill -TERM "-$child" 2>/dev/null || true; else kill -TERM "$child" 2>/dev/null || true; fi
}
trap 'stop_child; exit 1' INT TERM
. "$(pwd)/e2e/copy-watch.sh"
copy_step build
copy_watch "$$"

if [ -z "${E2E_REUSE_BUILD:-}" ] || [ ! -f "$BUILD/server.js" ]; then
  # One `next build` at a time on a host (AFK-3372). In a container the
  # lock is the container's own, so it never waits there.
  . "$(pwd)/scripts/build-lock.sh"
  trap 'release_build_lock' EXIT
  trap 'stop_child; release_build_lock; exit 1' INT TERM
  take_build_lock "the e2e build"
  started=$(date +%s)
  # As serve.sh builds: page data imports the store and opens it only where a
  # page sends it a statement (AFK-4381), so an empty one in memory, and none
  # of the server's environment. Its version is no commit's, so
  # the build is neither a release nor a tier. Under webpack, not Turbopack:
  # in a Linux container Turbopack's native heap passed 6 GiB and was killed
  # (AFK-1848, on 1 or 2 CPUs alike), where webpack's capped JS heap and one
  # page-data worker built in about 65 s. With no persistent cache
  # (next.config.ts's `webpack`, AFK-13095) the build's own peak was 3.50 GiB
  # at de38165a6, against 5.29 GiB with webpack's cache held in memory.
  case "${E2E_BUNDLER:-webpack}" in
    webpack) bundler="--webpack" carries="" ;;
    # Through build-carries.mjs, as `pnpm build` is (AFK-3758).
    turbopack) bundler="" carries="node scripts/build-carries.mjs" ;;
    *) echo "e2e: E2E_BUNDLER is webpack or turbopack, not $E2E_BUNDLER" >&2; exit 1 ;;
  esac
  # Under images/hub/build-memory.mjs, as the hub image builds (AFK-5268): it
  # reads the container's memory each second and prints a reading every 30 s,
  # then one `afk build memory peak:` line with the build's anon at most, the
  # phase it peaked in and the container's memory.max, so the lander's
  # output shows the build's own room beside `[afk] memory:`'s whole run.
  # It writes that line to $E2E_HOME/build-memory-peak too, which
  # e2e/build-peak.ts prints again as the run ends, since the hub keeps only
  # the output's last 16,000 characters (AFK-13041).
  in_background env -u PORT -u NODE_ENV HARNESS_DB="pglite:" AFK_BUILD_VERSION="e2e" AFK_BUILD_SKIP_TYPES=1 NEXT_TELEMETRY_DISABLED=1 \
    AFK_BUILD_CPUS="${AFK_BUILD_CPUS:-1}" AFK_BUILD_MEMORY_SECONDS=30 AFK_BUILD_MEMORY_SAMPLE_SECONDS=1 \
    AFK_BUILD_MEMORY_PEAK_FILE="$E2E_HOME/build-memory-peak" \
    NODE_OPTIONS="--max-old-space-size=3072" node images/hub/build-memory.mjs $carries npx next build $bundler
  release_build_lock
  trap 'stop_child; exit 1' INT TERM
  rm -rf "$BUILD/.next/static" "$BUILD/public"
  cp -R .next/static "$BUILD/.next/static"
  cp -R public "$BUILD/public"
  echo "e2e: built in $(( $(date +%s) - started ))s"
fi

mkdir -p "$E2E_HOME/home"
export AFK_HOME="$E2E_HOME/home"
export HARNESS_DB="pglite:$E2E_HOME/board"
# A session's shell names the board it was started from, which a server
# would hand on to the sessions it spawns (AFK-886).
unset AFK_URL AFK_SESSION_ID AFK_SIM_SET
export AFK_REAL_BOARD=false
# A tier, as the integration tier is: its stand-ins for outside services
# (`stub://`, Vercel's OAuth, AFK-6275) answer, and its clocks start no role
# session by themselves.
export AFK_TIER=1
# afk-tool on every session's PATH, as the runner image puts it there
# (AFK-7502): a scripted step's `afk-tool <tool>` call is the still of
# AFK-7503's call map.
mkdir -p "$E2E_HOME/bin"
printf '#!/bin/sh\nexec node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "%s/runner/afk-tool.mjs" "$@"\n' "$(pwd)" > "$E2E_HOME/bin/afk-tool"
chmod 755 "$E2E_HOME/bin/afk-tool"
export PATH="$E2E_HOME/bin:$PATH"
# Sessions get the environment a login shell gives (shell-env.ts), probed
# with little more than HOME. That is zsh where SHELL is unset, and a
# container has no zsh, no SHELL, and a login bash that exports no PATH. So
# there the server gets a home of its own whose profile exports this PATH.
# A session's `@playwright/mcp` launches Google Chrome, its `chrome`
# channel, which a Linux image such as the e2e check's carries none of: so
# there every browser call a click op's driver makes failed, "Chromium
# distribution 'chrome' is not found" (AFK-10901). Where no Chrome is at
# that channel's path and Playwright's own Chromium is installed, sessions
# launch that, with no sandbox, as a container's Chromium runs.
session_browser=""
if [ "$(uname)" = Linux ] && [ ! -x /opt/google/chrome/chrome ]; then
  for found in "${PLAYWRIGHT_BROWSERS_PATH:-/ms-playwright}"/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell \
    "${PLAYWRIGHT_BROWSERS_PATH:-/ms-playwright}"/chromium-*/chrome-linux*/chrome; do
    if [ -x "$found" ]; then session_browser="$found"; break; fi
  done
fi
if [ -n "$session_browser" ]; then
  export PLAYWRIGHT_MCP_BROWSER=chromium PLAYWRIGHT_MCP_EXECUTABLE_PATH="$session_browser" PLAYWRIGHT_MCP_SANDBOX=false
  echo "e2e: sessions' browser is $session_browser"
fi
if [ -z "${SHELL:-}" ]; then
  export SHELL=/bin/bash HOME="$E2E_HOME/user"
  mkdir -p "$HOME"
  printf 'export PATH="%s"\n' "$PATH" > "$HOME/.bash_profile"
  # And the pod's way out and its CA, which `npx @playwright/mcp` fetches
  # its server through as a session starts (AFK-10901), and the browser
  # above. The file is the pod's own, under E2E_HOME, and nothing prints it.
  for name in HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy NODE_USE_ENV_PROXY NODE_EXTRA_CA_CERTS SSL_CERT_FILE \
    PLAYWRIGHT_MCP_BROWSER PLAYWRIGHT_MCP_EXECUTABLE_PATH PLAYWRIGHT_MCP_SANDBOX; do
    eval "value=\${$name-}"
    if [ -n "$value" ]; then printf 'export %s='"'"'%s'"'"'\n' "$name" "$value" >> "$HOME/.bash_profile"; fi
  done
  chmod 600 "$HOME/.bash_profile"
fi
# `--no-wasm-code-gc` (AFK-4889, as vitest.config.mts says for AFK-2614):
# Node 24's V8 can free a wasm import wrapper twice under wasm code GC and
# abort with `Check failed: jit_page.has_value()` (nodejs/node#66366, V8's
# 9b8ca54d5a). The seed and the server both load PGlite's wasm, so both
# take it, on the command line since Node refuses it in NODE_OPTIONS. The
# build doesn't: Next hands its own flags to its workers in NODE_OPTIONS.
# The e2e image's node, 24.22.1, lacks the fix; take the flag off once
# .afk/checks.yaml's e2e image runs a node that carries it.
copy_step seed
case "${E2E_SEED:-journeys}" in
  journeys) in_background env E2E_PORT="$PORT_OF_E2E" node --no-wasm-code-gc --import tsx e2e/seed.mts > "$E2E_HOME/seed.json" ;;
  tier) in_background env -u AFK_TIER_SCALE AFK_TIER_PORT="$PORT_OF_E2E" node --no-wasm-code-gc --import tsx scripts/seed-tier.mts ;;
  *) echo "e2e: E2E_SEED is journeys or tier, not $E2E_SEED" >&2; exit 1 ;;
esac

# The accessibility clock's reader runs from this checkout, in a process of
# its own beside the server (AFK-9229), which the build can't carry.
export AFK_A11Y_READER="$(pwd)/scripts/a11y-read.mts"
cd "$BUILD"
# A webpack build bundles ws with an empty stand-in for its optional
# bufferutil, so a websocket afk itself dials, as a session's screen is, threw
# "mask is not a function" on its first frame (AFK-10221): ws's own masking
# instead, as Turbopack's build reaches it.
export WS_NO_BUFFER_UTIL=1
# The deployed instance's side ports are the real board's: ephemeral here.
export PORT="$PORT_OF_E2E" HOSTNAME=127.0.0.1 AFK_PTY_PORT=0 AFK_DESIGN_PORT=0
echo "e2e: serving on http://127.0.0.1:$PORT"
copy_step server
exec node --no-wasm-code-gc server.js
