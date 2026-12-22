# One check's command, and the CPU its container spent on it (AFK-4325):
#
#   sh scripts/cpu-use.sh '<command>' [<argument>...]
#
# Every `run:` line in .afk/checks.yaml, and setup's install, goes through
# this, so each run prints one line of what it used beside its output:
#
#   [afk] cpu: 61.2 s over 30.4 s, 2.01 CPUs; throttled 12 of 310 periods, 0.4 s; cpu.max 200000 100000; x86_64
#
# The figures are the container's own cgroup (/sys/fs/cgroup/cpu.stat:
# usage_usec, nr_periods, nr_throttled, throttled_usec), read before and
# after the command alone, and the wall time from /proc/uptime between the
# same two reads. CPU over wall is what a check's `cpu:` is set from, at the
# high end of its runs on the checks pool (Verification standard 1.2.8);
# throttling shows where a declared `cpu:` binds. A place with no cgroup v2
# file prints that it has none. It exits with the command's own status.
#
# A second line gives the memory it held (AFK-5293): the peak of the
# container's anonymous memory (`anon` in memory.stat), read each second while
# the command runs, which is what a check's `memory:` is set from with a fifth
# to spare (Verification standard 1.2.8), and the container's `memory.peak`,
# which counts page cache too. Checks that share a pod run one after another
# in its one container, so each one's anon peak is its own. Then it gives
# the container's limit, `memory.max`, so the line reads whole without the
# checks file at the run's commit: the landing-speed reading flags a check
# whose peak leaves less than a fifth of itself as room under the limit the
# run ran under (AFK-5645). `max` is a container with no limit.
#
# After the limit it gives the held peak (AFK-9259): what the kernel can't
# drop at once, the anon with the file pages still dirty or under writeback
# and shmem (`file_dirty`, `file_writeback`, `shmem`), read each second with
# the anon. A cold install fills `memory.peak` to `memory.max` with page cache
# the kernel reclaims, so setup's room is read from this instead. It comes
# last so a reader that matches the line up to `memory.max` still reads it.
#
#   [afk] memory: anon peak 2.84 GiB, sampled each second; memory.peak 3.10 GiB; memory.max 4.75 GiB; held peak 2.95 GiB
set -u
# A command that crashes writes no core dump (AFK-14815): the kernel writes
# one into the command's directory, a check's /work, where another check
# reads it as part of the tree.
ulimit -c 0 2>/dev/null
stat() { awk -v k="$1" '$1 == k { print $2 }' /sys/fs/cgroup/cpu.stat 2>/dev/null; }
up() { cut -d' ' -f1 /proc/uptime 2>/dev/null; }
# The anon and the held figure, read from one look at memory.stat.
anon() { awk '$1 == "anon" { a = $2; n = 1 } $1 == "file_dirty" || $1 == "file_writeback" || $1 == "shmem" { h += $2 } END { if (n) print a, a + h }' /sys/fs/cgroup/memory.stat 2>/dev/null; }
peak=$(mktemp 2>/dev/null || echo "/tmp/afk-cpu-use.$$")
echo 0 0 > "$peak"
if [ -n "$(anon)" ]; then
  # Its output goes nowhere (AFK-14819): `kill` ends the subshell but not the
  # `sleep` it waits on, which would hold the caller's pipe open for up to a
  # second after the command ends.
  ( p=0; q=0; while :; do set -- $(anon); if [ $# -eq 2 ]; then m=0; [ "$1" -gt "$p" ] && p=$1 m=1; [ "$2" -gt "$q" ] && q=$2 m=1; [ $m = 1 ] && echo "$p $q" > "$peak"; fi; sleep 1; done ) >/dev/null 2>&1 &
  sampler=$!
else
  sampler=
fi
u0=$(stat usage_usec); p0=$(stat nr_periods); n0=$(stat nr_throttled); t0=$(stat throttled_usec); w0=$(up)
# Arguments after the command are its own, as a still's run appends its test
# and reporter to the check's command (`still-take.ts`).
cmd=$1
shift
if [ $# -gt 0 ]; then sh -c "$cmd \"\$@\"" sh "$@"; else sh -c "$cmd"; fi
status=$?
[ -n "$sampler" ] && kill "$sampler" 2>/dev/null
u1=$(stat usage_usec); p1=$(stat nr_periods); n1=$(stat nr_throttled); t1=$(stat throttled_usec); w1=$(up)
max=$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo none)
arch=$(uname -m)
if [ -n "$u0" ] && [ -n "$u1" ] && [ -n "$w0" ] && [ -n "$w1" ]; then
  awk -v u0="$u0" -v u1="$u1" -v w0="$w0" -v w1="$w1" -v p0="${p0:-0}" -v p1="${p1:-0}" -v n0="${n0:-0}" -v n1="${n1:-0}" -v t0="${t0:-0}" -v t1="${t1:-0}" -v max="$max" -v arch="$arch" 'BEGIN {
    cpu = (u1 - u0) / 1e6; wall = w1 - w0; cpus = 0
    if (wall > 0) cpus = cpu / wall
    printf "[afk] cpu: %.1f s over %.1f s, %.2f CPUs; throttled %d of %d periods, %.1f s; cpu.max %s; %s\n", cpu, wall, cpus, n1 - n0, p1 - p0, (t1 - t0) / 1e6, max, arch
  }'
else
  echo "[afk] cpu: no cgroup v2 cpu.stat here; cpu.max $max; $arch"
fi
if [ -n "$sampler" ]; then
  set -- $(cat "$peak" 2>/dev/null) 0 0; p=$1; q=$2
  set -- $(anon)
  if [ $# -eq 2 ]; then [ "$1" -gt "$p" ] && p=$1; [ "$2" -gt "$q" ] && q=$2; fi
  mp=$(cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo none)
  mm=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo none)
  awk -v p="$p" -v q="$q" -v mp="$mp" -v mm="$mm" 'function gib(x) { return x ~ /^[0-9]+$/ ? sprintf("%.2f GiB", x / 1073741824) : x }
    BEGIN { printf "[afk] memory: anon peak %.2f GiB, sampled each second; memory.peak %s; memory.max %s; held peak %.2f GiB\n", p / 1073741824, gib(mp), gib(mm), q / 1073741824 }'
else
  echo "[afk] memory: no cgroup v2 memory.stat here"
fi
rm -f "$peak"
exit "$status"
