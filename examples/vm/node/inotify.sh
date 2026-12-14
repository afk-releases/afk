#!/bin/sh
#
# The one node's inotify limits (AFK-14095), run by install.sh before k3s
# starts:
#
#   inotify.sh <sysctl.d dir> <inotify dir> <instances> <watches>
#
# <sysctl.d dir> is /etc/sysctl.d and <inotify dir> /proc/sys/fs/inotify on
# the node. 90-afk-inotify.conf there sets fs.inotify.max_user_instances and
# fs.inotify.max_user_watches, each the higher of the node's value now and
# its floor, so a limit something else set higher is never lowered at boot.
# The file is rewritten, through a temporary name systemd-sysctl doesn't
# read, only when its text changes. Each limit below its floor is raised now
# too. Prints a line a limit: its name, what it was, its floor, and raised
# or kept.
set -eu
etc=$1 proc=$2
conf="$etc/90-afk-inotify.conf"
text="# afk's floors for inotify on the one node (AFK-14095): written by examples/vm/node/inotify.sh."
for lim in "max_user_instances $3" "max_user_watches $4"; do
  set -- $lim
  have=$(cat "$proc/$1")
  if [ "$have" -ge "$2" ]; then
    text="$text
fs.inotify.$1 = $have"
    echo "$1 $have $2 kept"
  else
    echo "$2" > "$proc/$1"
    text="$text
fs.inotify.$1 = $2"
    echo "$1 $have $2 raised"
  fi
done
if [ "$(cat "$conf" 2>/dev/null || true)" != "$text" ]; then
  printf '%s\n' "$text" > "$etc/.90-afk-inotify.tmp"
  chmod 0644 "$etc/.90-afk-inotify.tmp"
  mv -f "$etc/.90-afk-inotify.tmp" "$conf"
fi
