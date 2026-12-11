#!/bin/sh
# node.sh upgrade|reboot (AFK-13696): what the k3s upgrade image does on the
# node, run by k3s's system-upgrade-controller as a Plan's job, privileged,
# in the host's PID namespace, with the host's root at /host. The two Plans
# its admission policy admits (deploy/cluster-base/node-upgrader.yaml) pass
# one word each.
#
# upgrade: puts /opt/k3s, the binary the image was built with, in place of
# the one the node's k3s runs, then sends that k3s SIGTERM, so its
# supervisor (systemd's k3s.service, Restart=always, KillMode=process)
# starts it again on the new binary while the pods run on. It refuses to go
# backwards or to skip a minor version, which k3s doesn't support, and does
# nothing where the node already runs this binary, so the controller's job
# succeeds again on a node that has it.
#
# reboot: reboots the node through its own systemd, as a person's
# `systemctl reboot` would. The controller runs the job again once the node
# is back, so before rebooting it writes the boot it is leaving under
# /var/lib/afk-node, keyed by the Plan's hash, and a run that finds a later
# boot there has seen its reboot through and succeeds.
set -eu

HOST=${AFK_NODE_HOST:-/host}
NEW=${AFK_NODE_NEW:-/opt/k3s}

fail() { echo "node.sh: $*" >&2; exit 1; }

# The one k3s server or agent in the host's own PID namespace, read from
# the host's procfs: a process running a binary named k3s, whose title
# (which k3s rewrites, as "k3s server") names it a server or an agent. Its
# containerd runs the same binary under another title. A binary put in
# place before k3s restarted reads "<path> (deleted)".
k3s_pid() {
  ns=$(readlink "$HOST/proc/1/ns/pid")
  found=""
  for d in "$HOST"/proc/[0-9]*; do
    p=${d##*/}
    exe=$(readlink "$d/exe" 2>/dev/null) || continue
    exe=${exe% (deleted)}
    [ "${exe##*/}" = k3s ] || continue
    args=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null) || continue
    set -f; set -- $args; set +f
    [ $# -ge 2 ] && [ "${1##*/}" = k3s ] && { [ "$2" = server ] || [ "$2" = agent ]; } || continue
    [ "$(readlink "$d/ns/pid")" = "$ns" ] && found="$found $p"
  done
  set -- $found
  [ $# -eq 1 ] || fail "found $# k3s servers or agents in the host's PID namespace, not one"
  echo "$1"
}

# "v1.36.7+k3s1" from a binary's `--version`.
version_of() { "$1" --version 2>/dev/null | awk 'NR == 1 { print $3 }'; }

# 0 where $2 may follow $1: the same minor or the next, never older.
may_follow() {
  echo "$1 $2" | awk '{
    x = substr($1, 2); y = substr($2, 2); sub(/k3s/, "", x); sub(/k3s/, "", y)
    split(x, a, /[.+]/); split(y, b, /[.+]/)
    if (a[1] + 0 != b[1] + 0 || b[2] + 0 < a[2] + 0 || b[2] + 0 > a[2] + 1) exit 1
    if (b[2] + 0 == a[2] + 0 && (b[3] + 0 < a[3] + 0 || (b[3] + 0 == a[3] + 0 && b[4] + 0 < a[4] + 0))) exit 1
  }'
}

upgrade() {
  pid=$(k3s_pid)
  bin=$(readlink "$HOST/proc/$pid/exe")
  bin=${bin% (deleted)}
  [ -n "$bin" ] && [ -f "$HOST$bin" ] || fail "k3s ($pid) runs no binary found at $HOST$bin"
  if [ "$(sha256sum < "$NEW")" = "$(sha256sum < "$HOST$bin")" ]; then
    echo "node.sh: the node's k3s ($bin) is already $(version_of "$NEW")"
    return 0
  fi
  from=$(version_of "$HOST$bin")
  to=$(version_of "$NEW")
  [ -n "$from" ] && [ -n "$to" ] || fail "couldn't read the versions of $bin ($from) and the image's k3s ($to)"
  may_follow "$from" "$to" || fail "k3s $to can't follow $from: k3s goes forward one minor version at a time"
  cp "$NEW" "$HOST$bin.afk-new"
  chmod 755 "$HOST$bin.afk-new"
  mv "$HOST$bin.afk-new" "$HOST$bin"
  echo "node.sh: k3s $from at $bin is now $to; restarting k3s ($pid)"
  kill -TERM "$pid"
}

reboot_node() {
  hash=${SYSTEM_UPGRADE_PLAN_LATEST_HASH:?the controller names no plan hash}
  boot=$(cat "$HOST/proc/sys/kernel/random/boot_id")
  dir="$HOST/var/lib/afk-node"
  mark="$dir/reboot-$hash"
  if [ -f "$mark" ] && [ "$(cat "$mark")" != "$boot" ]; then
    echo "node.sh: the node rebooted for plan hash $hash (left boot $(cat "$mark"), now $boot)"
    return 0
  fi
  mkdir -p "$dir"
  echo "$boot" > "$mark"
  echo "node.sh: rebooting the node, leaving boot $boot"
  nsenter --target 1 --mount --uts --ipc --net --pid -- systemctl reboot
  # The job ends with the node; the controller runs it again once it's back.
  sleep "${AFK_NODE_REBOOT_WAIT:-3600}"
  fail "the node didn't reboot within ${AFK_NODE_REBOOT_WAIT:-3600}s"
}

case "${1:-}" in
  upgrade) upgrade ;;
  reboot) reboot_node ;;
  *) fail "usage: node.sh upgrade|reboot" ;;
esac
