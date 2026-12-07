import { CPU_WAIT_FIELDS, type CgroupCpu, type ResourceSample, type CpuWaitField, type ResourceSummary, type CpuWaitReading } from "./domain/resource-use.ts";
export { CPU_WAIT_FIELDS, type CgroupCpu, type ResourceSource, type ResourceSample, type CpuWaitField, type ResourceSummary, type CpuWaitReading } from "./domain/resource-use.ts";

/**
 * What a session uses, measured (AFK-739): the arithmetic, shared by the
 * runner that samples its own tree and the server that samples a session's
 * product services and summarises both.
 *
 * In the cluster (AFK-639) a session runs in a pod sized by its job, and a
 * pod lives as long as one runner. So the unit here is a **runner life**,
 * not a session: a session that rests and is revived is a new runner, and a
 * new pod. Every ~10 s the runner adds up its own process and every process
 * its tracker has seen beneath the CLI and still alive (`process-tree.ts`)
 * for resident memory, and takes the CPU time used since the last sample,
 * from its container's cgroup in a cell pod or from that tree elsewhere
 * ({@link UseSampler}). The server
 * keeps those samples for a week and, once the runner life has ended, a
 * summary of it for good: peak memory, p95 and peak CPU over one-minute
 * windows, CPU-seconds and live time.
 *
 * Resident memory summed per process counts a shared page once per process
 * that maps it, so the figure overstates what the tree holds. For a memory
 * limit that errs on the safe side, and the *Session resource use* document
 * says so.
 *
 * Only erasable TypeScript here: the runner runs this file under node's type
 * stripping, with no build step.
 */

/** How often a runner samples its tree. */
export const SAMPLE_MS = 10_000;

/** How often a runner hands its samples to the server. */
export const REPORT_MS = 60_000;

/** The CPU windows a summary's p95 and peak are taken over. */
export const WINDOW_MS = 60_000;

/**
 * One process's cumulative CPU time from `ps -o time=`: `MMM:SS.ss` on
 * macOS, `[DD-]HH:MM:SS` from procps on Linux. NaN for anything else.
 */
export function parseCpuTime(text: string): number {
  const m = /^(?:(\d+)-)?([\d:.]+)$/.exec(text.trim());
  if (!m) return NaN;
  const parts = m[2].split(":").map(Number);
  if (parts.some((p) => Number.isNaN(p))) return NaN;
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return (m[1] ? Number(m[1]) * 86_400 : 0) + seconds;
}

/** A process as a sample reads it: who it is (pid and start), and its counters now. */
export interface ProcessReading {
  /** `pid@lstart`, so a reused pid is a new process. */
  key: string;
  /** Cumulative CPU-seconds since it started. */
  cpuS: number;
  rssBytes: number;
}

/**
 * Turns cumulative counters into samples (AFK-13337), from a baseline the
 * runner reads at its start and never reports, so its first sample covers a
 * real interval rather than its own start-up and the CLI's.
 *
 * CPU comes from one of two sources for a whole runner life. Where the
 * container is the session's own (a cell pod, `own`) and its cgroup's
 * `cpu.stat` reads `usage_usec`, it is that counter's change: everything in
 * the container, counted by the kernel. Once it has read, a failed read
 * counts nothing and the next delta runs from the last good reading, never
 * the tree. Elsewhere (a Mac, or a server's container its other sessions
 * share) it is the process tree: a process seen before counts what it used
 * since, and one first seen counts nothing until its second sample, so a
 * process joining with a long life behind it adds none of it. That leaves
 * out each process's first interval, so a child shorter than a sample counts
 * nothing; a process that died between samples takes its last interval with
 * it too.
 *
 * Wherever `cpu.max` reads a quota, a sample's CPU is capped at it over the
 * interval the sample reports: no sample reads more cores than the container
 * may use. Memory is the tree's either way.
 */
export class UseSampler {
  readonly own: boolean;
  last = new Map<string, number>();
  /** The last `usage_usec` read, null until one is. */
  usage: number | null = null;
  lastAt: number | null = null;

  constructor(own: boolean) {
    this.own = own;
  }

  /** The reading at the runner's start: nothing reported, everything after counted from here. */
  baseline(readings: ProcessReading[], cgroup: CgroupCpu | null, now: number): void {
    this.sample(readings, cgroup, now);
  }

  sample(readings: ProcessReading[], cgroup: CgroupCpu | null, now: number): ResourceSample {
    const { treeS, rssBytes, next } = this.treeOf(readings);
    const intervalS = this.lastAt === null ? SAMPLE_MS / 1000 : Math.max(0.001, (now - this.lastAt) / 1000);
    const usedS = this.cpuOf(treeS, cgroup);
    const limit = cgroup?.limitCores ?? null;
    const cpuS = limit === null ? usedS : Math.min(usedS, limit * intervalS);
    this.last = next;
    this.lastAt = now;
    return { at: new Date(now).toISOString(), intervalS: round(intervalS), cpuS: round(cpuS), rssBytes };
  }

  /** The tree's memory, and the CPU its processes seen at the last sample used since. */
  treeOf(readings: ProcessReading[]): { treeS: number; rssBytes: number; next: Map<string, number> } {
    const next = new Map<string, number>();
    let treeS = 0;
    let rssBytes = 0;
    for (const r of readings) {
      if (next.has(r.key) || !Number.isFinite(r.cpuS)) continue;
      next.set(r.key, r.cpuS);
      const before = this.last.get(r.key);
      if (before !== undefined) treeS += Math.max(0, r.cpuS - before);
      rssBytes += r.rssBytes;
    }
    return { treeS, rssBytes, next };
  }

  /** The cgroup's CPU since its last good reading where it reads for this life, else the tree's. */
  cpuOf(treeS: number, cgroup: CgroupCpu | null): number {
    const usage = this.own ? (cgroup?.usageUsec ?? null) : null;
    if (usage === null) return this.usage === null ? treeS : 0;
    const before = this.usage;
    this.usage = usage;
    return before === null ? 0 : Math.max(0, usage - before) / 1e6;
  }
}

/**
 * Turns a container's cumulative CPU-wait counters into each sample's change
 * (AFK-5531), as {@link UseSampler} does the container's CPU time. The first
 * reading counts everything since the container started, which is the pod's
 * own time. A counter that went backwards counts nothing.
 */
export class CpuWaitSampler {
  last: CpuWaitReading = {};

  sample(reading: CpuWaitReading | null): Partial<Record<CpuWaitField, number>> {
    const out: Partial<Record<CpuWaitField, number>> = {};
    const next: CpuWaitReading = {};
    for (const f of CPU_WAIT_FIELDS) {
      const now = reading?.[f];
      if (now === undefined || !Number.isFinite(now)) continue;
      next[f] = now;
      out[f] = round(Math.max(0, now - (this.last[f] ?? 0)) / 1e6);
    }
    this.last = next;
    return out;
  }
}

/**
 * The summary of a series of samples. Windows are one minute from the first
 * sample; a window's cores are its CPU-seconds over the seconds its samples
 * cover, so a gap (a server away, a sleeping laptop) neither dilutes nor
 * inflates it. Null for no samples.
 */
export function summarise(samples: ResourceSample[]): ResourceSummary | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const first = Date.parse(sorted[0].at);
  const last = Date.parse(sorted[sorted.length - 1].at);
  const windows = new Map<number, { cpuS: number; s: number }>();
  let cpuS = 0;
  let peakRssBytes = 0;
  const waits: Record<CpuWaitField, number | null> = { throttledS: null, cpuSomeS: null, cpuFullS: null };
  for (const s of sorted) {
    cpuS += s.cpuS;
    // A store's row hands an unread field back as null, a report's leaves it out.
    for (const f of CPU_WAIT_FIELDS) if (s[f] != null) waits[f] = (waits[f] ?? 0) + s[f]!;
    peakRssBytes = Math.max(peakRssBytes, s.rssBytes);
    const w = Math.floor((Date.parse(s.at) - first) / WINDOW_MS);
    const window = windows.get(w) ?? { cpuS: 0, s: 0 };
    window.cpuS += s.cpuS;
    window.s += s.intervalS;
    windows.set(w, window);
  }
  const cores = [...windows.values()].filter((w) => w.s > 0).map((w) => w.cpuS / w.s).sort((a, b) => a - b);
  return {
    startedAt: sorted[0].at,
    endedAt: sorted[sorted.length - 1].at,
    liveS: round((last - first) / 1000 + sorted[0].intervalS),
    cpuS: round(cpuS),
    peakRssBytes,
    p95Cpu: round(nearestRank(cores, 0.95)),
    peakCpu: round(cores.length > 0 ? cores[cores.length - 1] : 0),
    samples: sorted.length,
    throttledS: waits.throttledS === null ? null : round(waits.throttledS),
    cpuSomeS: waits.cpuSomeS === null ? null : round(waits.cpuSomeS),
    cpuFullS: waits.cpuFullS === null ? null : round(waits.cpuFullS),
  };
}

function nearestRank(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
