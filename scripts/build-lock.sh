# One `next build` at a time on this host (AFK-3372). Sourced by serve.sh
# (a Do's builds).
#
# A build peaks at 5 to 6 GB. On the M5 one alone left the board's server at
# 510 MB resident; three side by side paged it down to 159 MB, and a
# paged-out server holds every route and every session's harness call while
# it faults back in.
# So builds queue here, at one path outside every clone and every home:
#
#   take_build_lock <what>   before `next build`; says when it waited
#   release_build_lock       after it, and from the caller's EXIT trap
#
# The lock is a symlink whose target is its holder's pid, made by `ln -s`,
# so taking it and naming the holder are one step. A holder that died is
# cleared by the next build that finds it, one clearer at a time
# (pid_lock_take, below).
#
# The wait is bounded (AFK_BUILD_WAIT_S, 600 s): past it the build runs
# anyway and says so, so a landing never hangs behind a build that never
# ends.
AFK_BUILD_LOCK="${AFK_BUILD_LOCK:-$HOME/.afk-build.lock}"
# Whether this process holds the lock, as a flag rather than a path, so a
# home with a space in it removes only its own (AFK-3132).
BUILD_LOCK_MINE=""

# The live pid holding <link>, or nothing.
build_lock_holder() {
  bl_owner="$(readlink "$1" 2>/dev/null || true)"
  if [ -n "$bl_owner" ] && kill -0 "$bl_owner" 2>/dev/null; then echo "$bl_owner"; fi
}

# A pid lock, which serve.sh's per-home locks take too (AFK-3413): a symlink
# at <link> whose target is its holder's pid. Taking it is one `ln -s`.
#
# A holder killed outright leaves its link behind, since its EXIT trap never
# runs, so a taker clears a dead holder's link. Reading it and removing it are
# two steps, and two takers that both read the same dead holder could each
# remove it, the second removing the link the first had just made. So a
# taker clears only under <link>.break, a link of its own taken by `ln -s`,
# and only while <link> still names the holder it found dead. A taker killed
# inside that step leaves its breaker behind, which the next clears the same
# way it would have cleared the lock: the race left is two takers both
# finding a breaker whose holder died within those few instructions.
#
# Before this, serve.sh's locks were directories holding a `pid` file. One
# left in that form is cleared once its pid has died, and waited on while
# its pid is live or not yet written, as before.
pid_lock_take() { # <link>; fails while a live holder has it
  while :; do
    if [ -d "$1" ] && [ ! -L "$1" ]; then
      pl_dead="$(cat "$1/pid" 2>/dev/null || true)"
      if [ -n "$pl_dead" ] && ! kill -0 "$pl_dead" 2>/dev/null; then
        pid_lock_clear "$1" "$pl_dead" dir
        continue
      fi
      return 1
    fi
    if ln -s "$$" "$1" 2>/dev/null; then
      # A directory made here since the check above takes the link inside it.
      [ "$(readlink "$1" 2>/dev/null || true)" = "$$" ] && return 0
      rm -f "$1/$$"
      return 1
    fi
    pl_dead="$(readlink "$1" 2>/dev/null || true)"
    # Read empty: its holder let go since `ln -s`, so take it again.
    [ -n "$pl_dead" ] || continue
    kill -0 "$pl_dead" 2>/dev/null && return 1
    pid_lock_clear "$1" "$pl_dead" link
  done
}

# Remove <link> where it still names <dead pid>, holding <link>.break while it looks.
pid_lock_clear() { # <link> <dead pid> <link|dir>
  if ! ln -s "$$" "$1.break" 2>/dev/null; then
    pl_breaker="$(readlink "$1.break" 2>/dev/null || true)"
    # Another taker is clearing: give it a moment and look again.
    if [ -z "$pl_breaker" ] || kill -0 "$pl_breaker" 2>/dev/null; then sleep 0.05; return; fi
    rm -f "$1.break"
    return
  fi
  if [ "$3" = dir ]; then
    [ "$(cat "$1/pid" 2>/dev/null || true)" = "$2" ] && rm -rf "$1"
  elif [ "$(readlink "$1" 2>/dev/null || true)" = "$2" ]; then
    rm -f "$1"
  fi
  rm -f "$1.break"
}

# Remove <link> where this process holds it, and only then.
pid_lock_release() { # <link>
  if [ "$(readlink "$1" 2>/dev/null || true)" = "$$" ]; then rm -f "$1"; fi
}

# Take <link> for this process, clearing a dead holder's; fails while a live one holds it.
build_lock_grab() { pid_lock_take "$1"; }

take_build_lock() { # <what is building>
  bl_started=$(date +%s)
  bl_waited=0
  bl_said=""
  while :; do
    if build_lock_grab "$AFK_BUILD_LOCK"; then BUILD_LOCK_MINE=1; break; fi
    bl_waited=$(( $(date +%s) - bl_started ))
    if [ "$bl_waited" -ge "${AFK_BUILD_WAIT_S:-600}" ]; then
      echo "build-lock: $1 waited ${bl_waited}s for another build on this host, and builds anyway"
      return 0
    fi
    if [ -z "$bl_said" ]; then
      echo "build-lock: $1 waits for the build under way on this host (pid $(build_lock_holder "$AFK_BUILD_LOCK")), for up to ${AFK_BUILD_WAIT_S:-600}s"
      bl_said=1
    fi
    sleep "${AFK_BUILD_POLL_S:-2}"
  done
  if [ -n "$bl_said" ]; then echo "build-lock: $1 waited ${bl_waited}s for another build on this host"; fi
  return 0
}

# Remove what this process holds, and only that.
release_build_lock() {
  if [ -n "$BUILD_LOCK_MINE" ]; then pid_lock_release "$AFK_BUILD_LOCK"; fi
  BUILD_LOCK_MINE=""
}
