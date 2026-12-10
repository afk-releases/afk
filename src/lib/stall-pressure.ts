/**
 * What the container waited on across a stall (AFK-13609). A hold the
 * profiler sampled only a few times in (194 samples of 6,635 expected at a
 * hub takeover on 10 Dec 2026) had its thread off the CPU, and missing
 * samples read the same for a call blocked in the kernel, such as a read
 * from a cold disk, and for a container starved of CPU or throttled at its
 * quota. The cgroup's own counters tell them apart: `cpu.stat`'s
 * `throttled_usec` (its CPU limit), and the `some` totals of
 * `cpu.pressure`, `io.pressure` and `memory.pressure`, the time at least one
 * of its tasks waited for a CPU, for I/O or for memory to be reclaimed, as
 * `pod-peaks.ts` reads the first two for the thread's shares. They count
 * every task in the container, the server's other threads and its child
 * processes too, so a wait the thread's hold mostly matches is read as the
 * thread's. Beside them, the node's own CPU `some` total says whether the
 * whole host was short of CPU.
 *
 * The stall log reads them at every window's read, a few small reads of
 * the cgroup's in-memory files, so a stall's is the change since the read
 * before it began. Where the files aren't there (a Mac, a cgroup v1 host, a
 * kernel without pressure stall information) each is unread, and the line
 * says nothing of them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { CGROUP_DIR, NODE_PRESSURE_DIR, readCgroupCpuWaits, readNodeCpuSome } from "./pod-peaks";

/** The cgroup's counters, in microseconds since it began, each null where unread. */
export interface PressureCounters {
  throttledUs: number | null;
  cpuUs: number | null;
  ioUs: number | null;
  memoryUs: number | null;
  /** The node's own: time some task on the host waited for a CPU. */
  nodeCpuUs: number | null;
}

/** What the container waited on across a stretch, in ms, each null where unread at either end. */
export interface Pressure {
  throttledMs: number | null;
  cpuMs: number | null;
  ioMs: number | null;
  memoryMs: number | null;
  nodeCpuMs: number | null;
}

function read(dir: string, file: string): string | null {
  try {
    return readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, file), "utf8");
  } catch {
    return null;
  }
}

/** The `some` line's `total=` out of a pressure file. */
export function someTotalOf(text: string | null): number | null {
  const m = text?.match(/^some .*\btotal=(\d+)$/m);
  return m ? Number(m[1]) : null;
}

/** The counters now. */
export function readPressure(dir = CGROUP_DIR, nodeDir = NODE_PRESSURE_DIR): PressureCounters {
  const cpu = readCgroupCpuWaits(undefined, dir);
  return {
    throttledUs: cpu?.throttledS ?? null,
    cpuUs: cpu?.cpuSomeS ?? null,
    ioUs: someTotalOf(read(dir, "io.pressure")),
    memoryUs: someTotalOf(read(dir, "memory.pressure")),
    nodeCpuUs: readNodeCpuSome(undefined, nodeDir),
  };
}

const delta = (a: number | null, b: number | null) => (a === null || b === null ? null : Math.max(0, b - a) / 1000);

/** The change from one reading to a later one. */
export function pressureAcross(before: PressureCounters, after: PressureCounters): Pressure {
  return {
    throttledMs: delta(before.throttledUs, after.throttledUs),
    cpuMs: delta(before.cpuUs, after.cpuUs),
    ioMs: delta(before.ioUs, after.ioUs),
    memoryMs: delta(before.memoryUs, after.memoryUs),
    nodeCpuMs: delta(before.nodeCpuUs, after.nodeCpuUs),
  };
}

/** How a line writes it: `waited=throttled 0ms, cpu 120ms, io 6104ms, memory 0ms, node cpu 140ms`, or nothing where nothing was read. */
export function pressureWords(p: Pressure | null | undefined): string {
  if (!p) return "";
  const parts = (
    [
      ["throttled", p.throttledMs],
      ["cpu", p.cpuMs],
      ["io", p.ioMs],
      ["memory", p.memoryMs],
      ["node cpu", p.nodeCpuMs],
    ] as const
  ).flatMap(([k, ms]) => (ms === null ? [] : [`${k} ${Math.round(ms)}ms`]));
  return parts.length ? `waited=${parts.join(", ")}` : "";
}
