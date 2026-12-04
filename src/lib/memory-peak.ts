/**
 * A pod's memory peak as its own script says it (AFK-4230), and the words
 * for a container killed at its limit (AFK-2586). A replay's pod, every
 * delivery Job (AFK-8998) and a Trivy scan (AFK-9922) say their peak on
 * {@link PEAK_MARK}, so a size
 * can be worked out from what the work held rather than guessed. Those
 * peaks count page cache, which fills a cold Terraform or Trivy run's
 * limit, so a delivery Job and a scan say their held peak too
 * ({@link HELD_MARK}).
 */

/** The line a pod says its memory's peak on, in bytes (AFK-4230). */
export const PEAK_MARK = "[afk] memory peak:";
/** Where a container reads its own cgroup's peak: cgroup v2's, else v1's. */
export const PEAK_FILES = ["/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"];

/**
 * The line a pod says its held peak on, in bytes (AFK-9922): the most of its
 * memory the kernel couldn't drop at once, its anon with the file pages
 * still dirty or under writeback and shmem, read from `memory.stat` each
 * second, as `scripts/cpu-use.sh` reads a check's (AFK-9259). Where the
 * page cache fills `memory.peak` to the limit, this is the size's reading.
 */
export const HELD_MARK = "[afk] held memory peak:";

/**
 * Shell that sums, into `afk_h`, what of the container's memory the kernel
 * can't drop at once, as `memory.stat` reads now.
 */
const HELD_NOW = `afk_h=0; while read -r afk_k afk_v; do case $afk_k in anon|file_dirty|file_writeback|shmem) afk_h=$((afk_h + afk_v)) ;; esac; done < /sys/fs/cgroup/memory.stat`;

/**
 * Shell that starts the sampler {@link SAY_PEAK} stops, its pid in
 * `afk_held`, where the container has cgroup v2's `memory.stat`: a
 * subshell that keeps the most it reads and says it on {@link HELD_MARK}
 * as it is stopped, reading once more first, so a stop before its first
 * read says what is held then rather than nothing (AFK-12872). It sleeps in a child it waits on, so the stop is heard
 * within the second, and its trap ends that child, whose output goes
 * nowhere, so nothing it leaves holds the script's output open.
 */
export const START_HELD = `afk_held=; if [ -r /sys/fs/cgroup/memory.stat ]; then ( q=0; s=; trap '[ -n "$s" ] && kill $s 2>/dev/null; ${HELD_NOW} 2>/dev/null; [ $afk_h -gt $q ] && q=$afk_h; echo "${HELD_MARK} $q"; exit 0' TERM; while :; do ${HELD_NOW}; [ $afk_h -gt $q ] && q=$afk_h; sleep 1 >/dev/null 2>&1 & s=$!; wait $s; done ) & afk_held=$!; fi`;

/** The highest peak a pod said, in bytes, or null where it said none (AFK-4230). */
export function peakOf(output: string): number | null {
  let most: number | null = null;
  for (const m of output.matchAll(/^\[afk\] memory peak: (\d+)\s*$/gm)) most = Math.max(most ?? 0, Number(m[1]));
  return most;
}

/** The highest held peak a pod said, in bytes, or null where it said none (AFK-9922). */
export function heldOf(output: string): number | null {
  let most: number | null = null;
  for (const m of output.matchAll(/^\[afk\] held memory peak: (\d+)\s*$/gm)) most = Math.max(most ?? 0, Number(m[1]));
  return most;
}

/** Bytes as a limit is written: 7.9g, or 640m below a GiB. */
export const sized = (bytes: number) => (bytes >= 1024 ** 3 ? `${Number((bytes / 1024 ** 3).toFixed(1))}g` : `${Math.round(bytes / 1024 ** 2)}m`);

/** What a record says of a pod's peak (AFK-4230). */
export function peakWords(peak: number | null, limitBytes: number | null): string {
  if (peak === null) return "[afk] the pod said no memory peak";
  return `[afk] the pod's memory peaked at ${sized(peak)}${limitBytes ? ` of its ${sized(limitBytes)}` : ""}`;
}

/** A Kubernetes memory quantity in bytes (`1Gi`, `256Mi`, `512M`, `1073741824`), or null where it isn't one. */
export function quantityBytes(q: string | undefined): number | null {
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|k|M|G|T)?$/.exec(q?.trim() ?? "");
  if (!m) return null;
  const unit = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, k: 1e3, M: 1e6, G: 1e9, T: 1e12 }[m[2] ?? ""] ?? 1;
  return Math.round(Number(m[1]) * unit);
}

/**
 * Shell that says its container's peak on {@link PEAK_MARK}, from the first
 * of {@link PEAK_FILES} it can read, and nothing where none is; first, where
 * {@link START_HELD} started a sampler, it stops it, which says the held peak.
 * A sampler stopped before its trap was set ends on the TERM itself, saying
 * nothing, so then this reads the held memory once and says that. A TERM
 * that reaches the sampler while it is still being forked, with the
 * shell's own trap in place, is lost (AFK-12872), so a resender whose
 * output goes nowhere sends it again each tenth of a second (each second,
 * where `sleep` takes no fraction) until the sampler is gone, and is
 * stopped once the wait returns.
 */
export const SAY_PEAK = `if [ -n "\${afk_held:-}" ]; then kill -TERM $afk_held 2>/dev/null; ( while sleep 0.1 || sleep 1; do kill -TERM $afk_held 2>/dev/null || exit 0; done ) >/dev/null 2>&1 & afk_r=$!; wait $afk_held 2>/dev/null || { ${HELD_NOW} 2>/dev/null; echo "${HELD_MARK} $afk_h"; }; kill $afk_r 2>/dev/null; fi; for f in ${PEAK_FILES.map((f) => `'${f}'`).join(" ")}; do if [ -r "$f" ]; then echo "${PEAK_MARK} $(cat "$f")"; break; fi; done`;

/**
 * A shell script run so that it says its container's peak as it ends
 * (AFK-8998): the script runs as a child of the shell, which passes a
 * TERM or INT on to it (so a Job's deadline still reaches the work), or
 * exits 143 without starting it where one comes first, waits
 * for it, says the peak on {@link PEAK_MARK}, and the held peak on
 * {@link HELD_MARK} while it ran, and exits with its code. A
 * peak said before an OOM kill of the whole container is lost with it, so
 * the kill's own words name the limit instead ({@link killedWords}).
 */
export function meteredScript(shell: string, script: string): string[] {
  const outer = [
    // Trapped before the child starts. The trap reads $!, set at the fork itself, not $c, set a command later, so a
    // TERM between the two still reaches the child (AFK-11637); one before the fork ends the shell before it starts one.
    `t=; trap 'if [ -n "$!" ]; then t=1; kill -TERM $! 2>/dev/null; else exit 143; fi' TERM INT`,
    `${shell} -c "$0" & c=$!`,
    // The child known, the trap names it, since the held peak's sampler starts next and takes $! (AFK-9922).
    `trap 't=1; kill -TERM $c 2>/dev/null' TERM INT`,
    START_HELD,
    `wait $c; rc=$?`,
    // A trapped signal ends a wait early, without the child's code: wait again for it, as often as one comes.
    `while [ -n "$t" ] && [ $rc -gt 128 ]; do t=; wait $c; rc=$?; done`,
    SAY_PEAK,
    `exit $rc`,
  ].join("; ");
  return [shell, "-c", outer, script];
}

/** One container's end, as a pod's status says it. */
export interface ContainerEnd {
  name: string;
  reason?: string;
  exitCode?: number;
  limitBytes: number | null;
}

/**
 * The words of a container killed at its memory limit (AFK-2586, AFK-8998),
 * naming the limit: OOMKilled, or a bare 137 that wasn't its pod's
 * deadline, which kills its containers with the same 137 (AFK-4890). Null
 * where it wasn't killed so.
 */
export function killedWords(end: Pick<ContainerEnd, "reason" | "exitCode" | "limitBytes">, deadline = false): string | null {
  if (end.reason !== "OOMKilled" && end.exitCode !== 137) return null;
  if (end.reason !== "OOMKilled" && deadline) return null;
  const limit = end.limitBytes ? ` of ${sized(end.limitBytes)}` : "";
  return end.reason === "OOMKilled" ? `it was killed at its memory limit${limit}` : `it was killed (exit 137), most likely at its memory limit${limit}`;
}
