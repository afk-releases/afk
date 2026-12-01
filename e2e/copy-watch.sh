# Readings of a copy serve.sh starts for a replay (AFK-4890), sourced by
# serve.sh. A hub's replay of afk's journeys serves afk in its own pod
# (.afk/journeys.yaml's copy:), and its pod prints the copy's log only where
# the copy exits or the replay's wait runs out. Replays that never answered
# within the pod's deadline left no line of the copy, so where
# E2E_SERVE_WITHIN is set, serve.sh reads the pod every E2E_READ_EVERY_S
# (300 s) until afk answers on its health path, and past E2E_SERVE_WITHIN
# seconds stops itself and everything under it, so the replay prints its log
# while the pod still runs. Each reading says how long it has been, which
# step is under way, the CPU seconds the pod's cgroup has used, its CPU and
# memory pressure, its memory, whether the port listens and how long one
# health probe took, and the biggest live processes by RSS. A build can print
# more than the 80 lines a replay keeps of the log after a reading, so the
# stop repeats every reading. Unset, as the lander's e2e check leaves it,
# nothing here runs.

# One line of a cgroup v2 pressure file's avg60, as "some 1.2 full 0.4".
copy_pressure() { # <file>
  [ -r "$1" ] || { echo "n/a"; return; }
  awk '{ for (i = 2; i <= NF; i++) if ($i ~ /^avg60=/) { sub(/avg60=/, "", $i); printf "%s%s %s", (NR > 1 ? " " : ""), $1, $i } }' "$1"
}

copy_mib() { # <file>
  if [ -r "$1" ]; then awk '{ if ($1 == "max") print "max"; else printf "%dM", $1 / 1048576 }' "$1"; else echo "n/a"; fi
}

# One health probe of the copy: refused, listening without answering in 5 s, or answering, and in how long.
copy_probe() {
  command -v curl >/dev/null 2>&1 || { echo "no curl to probe with"; return; }
  p_rc=0
  p_out=$(curl -s -o /dev/null --max-time 5 -w '%{http_code} in %{time_total}s' "http://127.0.0.1:$PORT_OF_E2E/api/version" 2>/dev/null) || p_rc=$?
  case "$p_rc" in
    0) echo "answers $p_out" ;;
    7) echo "nothing listens on $PORT_OF_E2E" ;;
    28) echo "listens, no answer in 5s" ;;
    *) echo "curl exit $p_rc after $p_out" ;;
  esac
}

# The live processes with the most resident memory, as "next-server 6912M, node 210M".
copy_biggest() {
  for f in /proc/[0-9]*/status; do awk '/^Name:/ { n = $2 } /^VmRSS:/ { print $2, n }' "$f" 2>/dev/null; done |
    sort -rn | head -n 8 | awk '{ printf "%s%s %dM", (NR > 1 ? ", " : ""), $2, $1 / 1024 }'
}

copy_reading() {
  r_cpu=$(awk '$1 == "usage_usec" { printf "%ds", $2 / 1000000 }' /sys/fs/cgroup/cpu.stat 2>/dev/null)
  echo "e2e: at $(( $(date +%s) - copy_started ))s, $(cat "$E2E_HOME/step" 2>/dev/null); cpu used ${r_cpu:-n/a}; cpu pressure $(copy_pressure /sys/fs/cgroup/cpu.pressure); memory pressure $(copy_pressure /sys/fs/cgroup/memory.pressure); memory $(copy_mib /sys/fs/cgroup/memory.current) of $(copy_mib /sys/fs/cgroup/memory.max), peak $(copy_mib /sys/fs/cgroup/memory.peak); probe: $(copy_probe); biggest: $(copy_biggest)"
}

# Which step serve.sh is in, for the readings.
copy_step() { [ -z "${E2E_SERVE_WITHIN:-}" ] || echo "$1" > "$E2E_HOME/step"; }

# Start the readings, in the background, as serve.sh's own child; it reads serve.sh's pid as <pid>.
copy_watch() { # <pid>
  [ -n "${E2E_SERVE_WITHIN:-}" ] || return 0
  copy_started=$(date +%s)
  : > "$E2E_HOME/readings"
  (
    while sleep "${E2E_READ_EVERY_S:-300}"; do
      kill -0 "$1" 2>/dev/null || exit 0
      # Once afk answers, the replay's test has it: nothing more to read.
      if [ "$(cat "$E2E_HOME/step" 2>/dev/null)" = server ] && curl -s -o /dev/null --max-time 5 "http://127.0.0.1:$PORT_OF_E2E/api/version" 2>/dev/null; then exit 0; fi
      copy_reading | tee -a "$E2E_HOME/readings"
      if [ $(( $(date +%s) - copy_started )) -ge "$E2E_SERVE_WITHIN" ]; then
        echo "e2e: not answering after ${E2E_SERVE_WITHIN}s, so the copy stops. Its readings:"
        cat "$E2E_HOME/readings"
        kill -TERM "$1"
        exit 0
      fi
    done
  ) &
}
