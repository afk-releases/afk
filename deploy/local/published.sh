# shellcheck shell=bash
# Whether this checkout is one of afk-releases/afk (AFK-12421), which
# images.sh and up.sh read alike: published_from <checkout> prints the afk
# commit HEAD's Published-from: trailer names, a full sha, and nothing in any
# other checkout. git's own trailer parser reads it, so a body that mentions
# the trailer's name outside its trailers never turns a checkout of afk's
# private repo into a public one.
published_from() {
  local from
  from=$(git -C "$1" log -1 --format='%(trailers:key=Published-from,valueonly)' HEAD 2>/dev/null | tr -d '[:space:]')
  if [[ "$from" =~ ^[0-9a-f]{40}$ ]]; then printf '%s\n' "$from"; fi
}
