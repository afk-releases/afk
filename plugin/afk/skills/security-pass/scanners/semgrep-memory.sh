# semgrep_memory [cgroup dir]: Semgrep's memory flag for scan.sh (AFK-8997),
# two thirds of the memory the pod's cgroup has free as it starts, in MiB.
# With no limit to read, or none left free, it prints nothing, Semgrep's own
# default: its run is then cut by the kernel, never by a figure of ours.
semgrep_memory() {
  cg=${1:-/sys/fs/cgroup}
  max=$(cat "$cg/memory.max" 2>/dev/null)
  cur=$(cat "$cg/memory.current" 2>/dev/null)
  case "$max" in
    ''|max) return 0 ;;
  esac
  [ -n "$cur" ] || return 0
  mib=$(( (max - cur) * 2 / 3 / 1048576 ))
  [ "$mib" -gt 0 ] && echo "--max-memory $mib"
  return 0
}
