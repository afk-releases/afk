#!/bin/sh
# The newest Playwright headless shell under PLAYWRIGHT_BROWSERS_PATH, started
# with --no-sandbox (AFK-14407): the `browser` check's AFK_STILLS_BROWSER, which
# `stillsBrowsers` in src/lib/design-render.ts puts first. Chrome refuses to
# start sandboxed as root, as a check's pod runs, and as a pod's own user where
# no user namespace is given, and design-stills, runner-uploads and pod-screen
# launch it without the flag.
set -eu
exe=$(ls -d "${PLAYWRIGHT_BROWSERS_PATH:?}"/chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell 2>/dev/null | sort -V | tail -n 1)
[ -n "$exe" ] || { echo "chrome-no-sandbox: no headless shell under $PLAYWRIGHT_BROWSERS_PATH" >&2; exit 127; }
exec "$exe" --no-sandbox "$@"
