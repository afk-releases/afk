import { readFile } from "node:fs/promises";

/**
 * The server container's memory as cgroup reads it, and the line past which
 * the hub's server readings call it bad, below `server-readings.ts` so afk's
 * one-turn line (`one-turn-line.ts`, AFK-8989) reads them without reaching
 * above itself.
 */

/** How often the server samples itself (`server-readings.ts`). */
export const SAMPLE_MS = 5_000;
/** How much of a limit memory may take before its group reads bad. */
export const MEMORY_ALERT_PCT = 80;

export type Read = (path: string) => Promise<string>;
export const readText: Read = (path) => readFile(/*turbopackIgnore: true*/ path, "utf8");

/** The container's memory: its working set and its limit, null where there is none. */
export interface CgroupMemory {
  bytes: number;
  max: number | null;
}

const statOf = (text: string, key: string): number | null => {
  const line = text.split("\n").find((l) => l.startsWith(`${key} `));
  const n = line ? Number(line.slice(key.length + 1)) : NaN;
  return Number.isFinite(n) ? n : null;
};

/**
 * The container's working set and limit, cgroup v2 first, then v1; null
 * where neither is there to read, as on a Mac. A limit of `max`, or v1's
 * page-rounded "none", is no limit.
 */
export async function readCgroupMemory(read: Read = readText): Promise<CgroupMemory | null> {
  try {
    const current = Number((await read("/sys/fs/cgroup/memory.current")).trim());
    const stat = await read("/sys/fs/cgroup/memory.stat").catch(() => "");
    const maxText = (await read("/sys/fs/cgroup/memory.max").catch(() => "max")).trim();
    if (!Number.isFinite(current)) return null;
    const max = maxText === "max" ? null : Number(maxText);
    return { bytes: Math.max(0, current - (statOf(stat, "inactive_file") ?? 0)), max: max !== null && Number.isFinite(max) ? max : null };
  } catch {
    // Not cgroup v2.
  }
  try {
    const usage = Number((await read("/sys/fs/cgroup/memory/memory.usage_in_bytes")).trim());
    const stat = await read("/sys/fs/cgroup/memory/memory.stat").catch(() => "");
    const limit = Number((await read("/sys/fs/cgroup/memory/memory.limit_in_bytes")).trim());
    if (!Number.isFinite(usage)) return null;
    return { bytes: Math.max(0, usage - (statOf(stat, "total_inactive_file") ?? 0)), max: Number.isFinite(limit) && limit < 2 ** 60 ? limit : null };
  } catch {
    return null;
  }
}
