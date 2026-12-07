import { readFileSync } from "node:fs";
import path from "node:path";
import type { CgroupCpu, CpuWaitReading } from "./domain/resource-use.ts";

/**
 * A cell session pod's memory peaks (AFK-1291), as its runner reads them.
 *
 * A container's cgroup `memory.peak` is the most its cgroup has held since
 * it started, counted by the kernel: every process in the container, page
 * cache included, which `ps` summed per process (`process-tree.ts`) never
 * is. It only ever rises, so a reading a minute loses nothing but the last
 * minute of a container that dies.
 *
 * Each container has a cgroup namespace of its own, so the runner reads only
 * its own container's (`/sys/fs/cgroup`). Each Compose sidecar copies its own
 * into the pod's meter volume from an exec readiness probe the cell agent
 * gives it (`sidecars` in `cell-agent/templates.mts`), and the cell agent
 * names them in `AFK_SIDECARS`, so a sidecar whose copy never came (its image
 * has no `sh`) reads as unknown rather than as absent.
 *
 * A kernel before 5.19 keeps no `memory.peak` (AFK-6628), as on OVH's
 * managed Kubernetes nodes, though cgroup v2's `memory.current` is there.
 * There the peak is sampled: the highest `memory.current` the runner read,
 * every ten seconds of its life (`SAMPLE_MS`), and each sidecar keeps its own
 * highest in its meter file. A short spike between two samples is missed, so
 * a sampled peak can read low, and the cell's capabilities say its peaks are
 * sampled.
 *
 * Only erasable TypeScript here: the runner runs this file under node's type
 * stripping, with no build step.
 */

/** The pod's meter volume, as `cell-agent/templates.mts` mounts it. */
export const METER_DIR = "/afk-meter";

/** What a Compose service's container name starts with in a pod, as `cell-agent/templates.mts` names it, the same by its type (AFK-9965). */
export const SERVICE_PREFIX = "svc-";

/** The container's own cgroup, through its cgroup namespace. */
export const CGROUP_DIR = "/sys/fs/cgroup";

/** A pod's peaks: the session's own container, and each sidecar's, null where unknown. */
export interface PodPeaks {
  sessionBytes: number | null;
  sidecars: Record<string, number | null>;
}

/** A cgroup file's one number, or null where it is missing or not a number. */
export function readBytes(file: string, read: (f: string) => string = (f) => readFileSync(/*turbopackIgnore: true*/ f, "utf8")): number | null {
  try {
    const n = Number(read(file).trim());
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  } catch {
    return null;
  }
}

/**
 * This pod's peaks now, or null outside a cell's pod: no cgroup peak to read
 * (a runner on a Mac) and no sidecars named. `sampled` is the highest
 * `memory.current` the runner has read, its own container's peak where the
 * kernel keeps no `memory.peak`.
 */
export function readPodPeaks(
  env: Record<string, string | undefined> = process.env,
  read?: (f: string) => string,
  dirs: { cgroup: string; meter: string } = { cgroup: CGROUP_DIR, meter: METER_DIR },
  sampled: number | null = null,
): PodPeaks | null {
  const sessionBytes = readBytes(path.join(/*turbopackIgnore: true*/ dirs.cgroup, "memory.peak"), read) ?? (sampled !== null && sampled > 0 ? Math.floor(sampled) : null);
  const names = (env.AFK_SIDECARS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[a-z0-9-]{1,63}$/.test(s));
  if (sessionBytes === null && names.length === 0) return null;
  const sidecars: Record<string, number | null> = {};
  for (const name of names) sidecars[name] = readBytes(path.join(/*turbopackIgnore: true*/ dirs.meter, name), read);
  return { sessionBytes, sidecars };
}

/**
 * What this pod's own container holds now (AFK-2625), its cgroup's
 * `memory.current`, or null outside a pod. Read with each sample, so a
 * window's use is what the container held then, not its life's peak.
 */
export function readCgroupCurrent(read?: (f: string) => string, dir: string = CGROUP_DIR): number | null {
  return readBytes(path.join(/*turbopackIgnore: true*/ dir, "memory.current"), read);
}

/** What a pod's own container holds at a sample (AFK-11422), each figure absent where it wasn't read. */
export interface CgroupHeld {
  /** `memory.current`, page cache and all. */
  cgroupBytes: number;
  /** Its working set, as the kubelet counts it: `memory.current` less `memory.stat`'s `inactive_file`. */
  workingSetBytes?: number;
  /** What the kernel can't reclaim: `memory.current` less `memory.stat`'s `file`, with `shmem` (counted in `file`) put back. */
  unreclaimableBytes?: number;
}

/**
 * What this pod's own container holds now (AFK-11422): its `memory.current`,
 * and, from one read of `memory.stat`, its working set and what the kernel
 * can't reclaim, which leave out the page cache it can (git objects,
 * `node_modules`, build output). Null outside a pod; only `cgroupBytes`
 * where `memory.stat` can't be read or lacks a line.
 */
export function readCgroupHeld(read: (f: string) => string = (f) => readFileSync(/*turbopackIgnore: true*/ f, "utf8"), dir: string = CGROUP_DIR): CgroupHeld | null {
  const cgroupBytes = readCgroupCurrent(read, dir);
  if (cgroupBytes === null) return null;
  let stat = "";
  try {
    stat = read(path.join(/*turbopackIgnore: true*/ dir, "memory.stat"));
  } catch {
    return { cgroupBytes };
  }
  const line = (key: string) => {
    const m = new RegExp(`^${key} (\\d+)$`, "m").exec(stat);
    return m ? Number(m[1]) : undefined;
  };
  const inactive = line("inactive_file");
  const file = line("file");
  const shmem = line("shmem") ?? 0;
  return {
    cgroupBytes,
    ...(inactive === undefined ? {} : { workingSetBytes: Math.max(0, cgroupBytes - inactive) }),
    ...(file === undefined ? {} : { unreclaimableBytes: Math.min(cgroupBytes, Math.max(0, cgroupBytes - file + shmem)) }),
  };
}

/**
 * What this container's cgroup reads of its CPU now (AFK-13337): `cpu.stat`'s
 * `usage_usec`, and `cpu.max`'s quota over its period as cores, null for
 * `max`. Null outside a cgroup v2 container, where neither file reads.
 */
export function readCgroupCpu(read: (f: string) => string = (f) => readFileSync(/*turbopackIgnore: true*/ f, "utf8"), dir: string = CGROUP_DIR): CgroupCpu | null {
  const text = (file: string) => {
    try {
      return read(path.join(/*turbopackIgnore: true*/ dir, file));
    } catch {
      return null;
    }
  };
  const stat = text("cpu.stat");
  const max = text("cpu.max");
  if (stat === null && max === null) return null;
  return { usageUsec: usageOf(stat), limitCores: limitOf(max) };
}

/** `cpu.stat`'s `usage_usec`, or null where unread. */
function usageOf(stat: string | null): number | null {
  const usage = Number(/^usage_usec (\d+)$/m.exec(stat ?? "")?.[1]);
  return Number.isFinite(usage) ? usage : null;
}

/** `cpu.max`'s quota over its period, in cores: null for `max`, or where unread. */
function limitOf(max: string | null): number | null {
  const m = /^(\d+) (\d+)\s*$/.exec(max ?? "");
  const limit = m ? Number(m[1]) / Number(m[2]) : NaN;
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/**
 * What this pod's own container has waited for CPU since it started
 * (AFK-5531), in microseconds: `cpu.stat`'s `throttled_usec`, and the `some`
 * and `full` lines' `total=` in `cpu.pressure`. A counter whose file or line
 * is missing is left out, so a kernel with no pressure files still reads its
 * throttling. Null outside a pod, where neither file is there.
 */
export function readCgroupCpuWaits(read: (f: string) => string = (f) => readFileSync(/*turbopackIgnore: true*/ f, "utf8"), dir: string = CGROUP_DIR): CpuWaitReading | null {
  const text = (file: string) => {
    try {
      return read(path.join(/*turbopackIgnore: true*/ dir, file));
    } catch {
      return null;
    }
  };
  const counter = (src: string | null, re: RegExp) => {
    const m = src === null ? null : re.exec(src);
    const n = m ? Number(m[1]) : NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  const stat = text("cpu.stat");
  const pressure = text("cpu.pressure");
  const out: CpuWaitReading = {};
  const throttled = counter(stat, /^throttled_usec (\d+)$/m);
  const some = counter(pressure, /^some .*\btotal=(\d+)/m);
  const full = counter(pressure, /^full .*\btotal=(\d+)/m);
  if (throttled !== undefined) out.throttledS = throttled;
  if (some !== undefined) out.cpuSomeS = some;
  if (full !== undefined) out.cpuFullS = full;
  return Object.keys(out).length > 0 ? out : null;
}

/** Where the kernel keeps the whole host's pressure: not namespaced, so a container reads its node's. */
export const NODE_PRESSURE_DIR = "/proc/pressure";

/**
 * How long the node's tasks have waited for CPU since it booted (AFK-11714), in
 * microseconds: the `some` line's `total=` of `/proc/pressure/cpu`, time in which
 * at least one task on the host was runnable and not running. Null where the
 * kernel keeps no pressure file, as off Linux.
 */
export function readNodeCpuSome(read: (f: string) => string = (f) => readFileSync(/*turbopackIgnore: true*/ f, "utf8"), dir: string = NODE_PRESSURE_DIR): number | null {
  let text: string;
  try {
    text = read(path.join(/*turbopackIgnore: true*/ dir, "cpu"));
  } catch {
    return null;
  }
  const n = Number(/^some .*\btotal=(\d+)/m.exec(text)?.[1]);
  return Number.isFinite(n) ? n : null;
}

/**
 * How stalled for memory this pod's own container is now (AFK-3602): the
 * `full` line of its cgroup's `memory.pressure`, the share of the last ten
 * and sixty seconds in which every task in it waited on memory, in percent.
 * A container held past `memory.high` with nothing left to reclaim sits near
 * the top of it, slowed or frozen, where no kill comes. Null outside a pod,
 * or where the kernel keeps no pressure file.
 */
export interface MemoryPressure {
  fullAvg10: number;
  fullAvg60: number;
}

export function readMemoryPressure(read: (f: string) => string = (f) => readFileSync(/*turbopackIgnore: true*/ f, "utf8"), dir: string = CGROUP_DIR): MemoryPressure | null {
  let text: string;
  try {
    text = read(path.join(/*turbopackIgnore: true*/ dir, "memory.pressure"));
  } catch {
    return null;
  }
  return cleanPressure(memoryPressureOf(text));
}

function memoryPressureOf(text: string): Partial<MemoryPressure> {
  const line = /^full (.*)$/m.exec(text)?.[1] ?? "";
  const avg = (name: string) => Number(new RegExp(`\\b${name}=([0-9.]+)`).exec(line)?.[1]);
  return { fullAvg10: avg("avg10"), fullAvg60: avg("avg60") };
}

/** A report's memory pressure, or null where it is not one: each average a percentage. */
export function cleanPressure(v: unknown): MemoryPressure | null {
  const p = v as Partial<MemoryPressure> | null | undefined;
  if (!p || typeof p !== "object") return null;
  const pct = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100;
  return pct(p.fullAvg10) && pct(p.fullAvg60) ? { fullAvg10: p.fullAvg10 as number, fullAvg60: p.fullAvg60 as number } : null;
}

/** A report's peaks, minus anything that is not one, or null. */
export function cleanPeaks(v: unknown): PodPeaks | null {
  const p = v as Partial<PodPeaks> | null | undefined;
  if (!p || typeof p !== "object") return null;
  const bytes = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : null);
  const sidecars: Record<string, number | null> = {};
  if (p.sidecars && typeof p.sidecars === "object") {
    for (const [k, n] of Object.entries(p.sidecars).slice(0, 32)) if (/^[a-z0-9-]{1,63}$/.test(k)) sidecars[k] = bytes(n);
  }
  const sessionBytes = bytes(p.sessionBytes);
  if (sessionBytes === null && Object.keys(sidecars).length === 0) return null;
  return { sessionBytes, sidecars };
}

/**
 * Two readings of one runner life's peaks as one: the higher of each, since
 * a peak only rises within a container, and a sidecar that restarted begins
 * again from nothing. A sidecar known in either stays named.
 */
export function mergePeaks(a: PodPeaks | null, b: PodPeaks | null): PodPeaks | null {
  if (!a) return b;
  if (!b) return a;
  const max = (x: number | null | undefined, y: number | null | undefined) => (x == null ? (y ?? null) : y == null ? x : Math.max(x, y));
  const sidecars: Record<string, number | null> = { ...a.sidecars };
  for (const [k, n] of Object.entries(b.sidecars)) sidecars[k] = max(sidecars[k], n);
  return { sessionBytes: max(a.sessionBytes, b.sessionBytes), sidecars };
}

/** A container the kernel killed for its memory, as a runner life's row keeps it. */
export interface OomKillRecord {
  container: string;
  at: string;
  limitBytes: number | null;
  exitCode: number | null;
}

/**
 * What recording a kill held (AFK-9965): `first`, new and the first of its
 * container on its life's row; `again`, new after an earlier one of that
 * container; null, a kill the row already held.
 */
export type OomKillHeld = "first" | "again" | null;

/** A row's kills with one more, unless it already has that container's kill at that moment. */
export function withOomKill(held: OomKillRecord[], kill: OomKillRecord): OomKillRecord[] | null {
  if (held.some((k) => k.container === kill.container && k.at === kill.at)) return null;
  return [...held, kill].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}
