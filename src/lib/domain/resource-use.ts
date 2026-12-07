/**
 * What a session's resource samples and summaries are (AFK-739), and the
 * CPU-wait fields a sample may carry (AFK-5531), in the model (AFK-8887): the
 * runner, `resource-use.ts`'s arithmetic, `pod-peaks.ts` and the store all
 * read them from here. Only erasable TypeScript, and no imports, since the
 * runner runs it under node's type stripping.
 */

/** Whose a sample is: a runner's tree, or the product services attributed to it (or to a product). */
export type ResourceSource = "session" | "services";

/** One sample, as the runner hands it over. */
export interface ResourceSample {
  /** When it was taken, ISO. */
  at: string;
  /** The seconds it covers: since the sample before, the runner's unreported baseline for the first (AFK-13337). */
  intervalS: number;
  /**
   * CPU-seconds used over that interval: the change in its container's
   * cgroup `usage_usec` in a cell pod, elsewhere summed over the tree, a
   * process counted from its second sample (AFK-13337). Capped at the
   * container's `cpu.max` over the interval, where it has one.
   */
  cpuS: number;
  /** Resident memory at `at`, summed over the tree. */
  rssBytes: number;
  /**
   * In a cell's pod (AFK-2625), what its container's cgroup holds at `at`
   * (`memory.current`), page cache included, as the kubelet counts it.
   * Absent outside a pod, and from a runner from before.
   */
  cgroupBytes?: number;
  /**
   * Beside it (AFK-11422), from its `memory.stat`: its working set
   * (`memory.current` less `inactive_file`), as the kubelet's eviction
   * counts it and a learned size reads it, and what the kernel can't reclaim
   * (less `file`, with `shmem` put back). Absent where `cgroupBytes` is, and
   * from a runner from before.
   */
  workingSetBytes?: number;
  unreclaimableBytes?: number;
  /**
   * In a cell's pod (AFK-5531), the seconds its container spent throttled
   * at its CPU limit over the interval (`cpu.stat`'s `throttled_usec`), and
   * the seconds some or all of its tasks waited for a CPU (`cpu.pressure`'s
   * `some` and `full` totals). Each is absent where it wasn't read: outside a
   * pod, from a runner from before, and the pressure pair on a kernel with no
   * `cpu.pressure`.
   */
  throttledS?: number;
  cpuSomeS?: number;
  cpuFullS?: number;
}

/**
 * A container's CPU as its cgroup reads it (AFK-13337): `cpu.stat`'s
 * cumulative `usage_usec`, and `cpu.max`'s quota over its period in cores.
 * Each is null where unread, the limit also where `cpu.max` says `max`.
 */
export interface CgroupCpu {
  usageUsec: number | null;
  limitCores: number | null;
}

/** The CPU-wait fields a sample may carry (AFK-5531). */
export const CPU_WAIT_FIELDS = ["throttledS", "cpuSomeS", "cpuFullS"] as const;
export type CpuWaitField = (typeof CPU_WAIT_FIELDS)[number];

/** What one runner life, or one product-day of services, used. */
export interface ResourceSummary {
  startedAt: string;
  endedAt: string;
  /** Wall-clock seconds from the first sample's interval to the last sample. */
  liveS: number;
  cpuS: number;
  peakRssBytes: number;
  /** Cores in use, the 95th percentile of the one-minute windows (nearest rank). */
  p95Cpu: number;
  /** Cores in use, the busiest one-minute window. */
  peakCpu: number;
  samples: number;
  /**
   * The life's CPU-wait seconds (AFK-5531), summed over the samples that
   * carried each; null where none did, never zero.
   */
  throttledS: number | null;
  cpuSomeS: number | null;
  cpuFullS: number | null;
}

/** A container's cumulative CPU-wait counters, in microseconds, as its cgroup holds them; absent where unread. */
export type CpuWaitReading = Partial<Record<CpuWaitField, number>>;
