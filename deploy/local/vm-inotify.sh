# The VM's inotify limits (AFK-14078), run by up.sh's vm_inotify in a
# container on the node image, privileged where it raises them:
#   vm-inotify.sh <dir> <instances> <watches> [--read]
# <dir> is /proc/sys/fs/inotify there. Each limit below its floor is raised
# to it, or with --read only named; one at or above it is left as it is.
# Prints a line a limit: its name, what it was, its floor, and raised,
# below or kept.
set -eu
d=$1 mode=${4:-}
for lim in "max_user_instances $2" "max_user_watches $3"; do
  set -- $lim
  have=$(cat "$d/$1")
  if [ "$have" -ge "$2" ]; then
    echo "$1 $have $2 kept"
  elif [ "$mode" = --read ]; then
    echo "$1 $have $2 below"
  else
    echo "$2" > "$d/$1"
    echo "$1 $have $2 raised"
  fi
done
