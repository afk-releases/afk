/**
 * A pod's memory peak as its own script says it (AFK-4230), and the words
 * for a container killed at its limit (AFK-2586). A replay's pod, every
 * delivery Job (AFK-8998) and a Trivy scan (AFK-9922) say their peak on
 * {@link PEAK_MARK}, so a size
 * can be worked out from what the work held rather than guessed.
 */

/** The line a pod says its memory's peak on, in bytes (AFK-4230). */
export const PEAK_MARK = "[afk] memory peak:";
/** Where a container reads its own cgroup's peak: cgroup v2's, else v1's. */
export const PEAK_FILES = ["/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"];

/** The highest peak a pod said, in bytes, or null where it said none (AFK-4230). */
export function peakOf(output: string): number | null {
  let most: number | null = null;
  for (const m of output.matchAll(/^\[afk\] memory peak: (\d+)\s*$/gm)) most = Math.max(most ?? 0, Number(m[1]));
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

/** Shell that says its container's peak on {@link PEAK_MARK}, from the first of {@link PEAK_FILES} it can read, and nothing where none is. */
export const SAY_PEAK = `for f in ${PEAK_FILES.map((f) => `'${f}'`).join(" ")}; do if [ -r "$f" ]; then echo "${PEAK_MARK} $(cat "$f")"; break; fi; done`;

/**
 * A shell script run so that it says its container's peak as it ends
 * (AFK-8998): the script runs as a child of the shell, which passes a
 * TERM or INT on to it (so a Job's deadline still reaches the work), or
 * exits 143 without starting it where one comes first, waits
 * for it, says the peak on {@link PEAK_MARK} and exits with its code. A
 * peak said before an OOM kill of the whole container is lost with it, so
 * the kill's own words name the limit instead ({@link killedWords}).
 */
export function meteredScript(shell: string, script: string): string[] {
  const outer = [
    // Trapped before the child starts. The trap reads $!, set at the fork itself, not $c, set a command later, so a
    // TERM between the two still reaches the child (AFK-11637); one before the fork ends the shell before it starts one.
    `t=; trap 'if [ -n "$!" ]; then t=1; kill -TERM $! 2>/dev/null; else exit 143; fi' TERM INT`,
    `${shell} -c "$0" & c=$!`,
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
