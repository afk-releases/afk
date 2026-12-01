import type { RoomResources } from "../cells/types";

/**
 * CPU, memory and node-local disk, as a pod's requests count them on the
 * environments pool (AFK-8179): sums, the room left, what falls short, and
 * how a refusal words each.
 */

export const NO_RESOURCES: RoomResources = { cpuMillis: 0, memoryBytes: 0, diskBytes: 0 };

const KEYS = ["cpuMillis", "memoryBytes", "diskBytes"] as const;
export type ResourceKey = (typeof KEYS)[number];

export function addResources(a: RoomResources, b: RoomResources): RoomResources {
  return { cpuMillis: a.cpuMillis + b.cpuMillis, memoryBytes: a.memoryBytes + b.memoryBytes, diskBytes: a.diskBytes + b.diskBytes };
}

export function subtractResources(a: RoomResources, b: RoomResources): RoomResources {
  return { cpuMillis: a.cpuMillis - b.cpuMillis, memoryBytes: a.memoryBytes - b.memoryBytes, diskBytes: a.diskBytes - b.diskBytes };
}

export function scaleResources(a: RoomResources, n: number): RoomResources {
  return { cpuMillis: a.cpuMillis * n, memoryBytes: a.memoryBytes * n, diskBytes: a.diskBytes * n };
}

/** Which of the three `free` holds less of than `need`, in CPU, memory, disk order. */
export function shortOf(free: RoomResources, need: RoomResources): ResourceKey[] {
  return KEYS.filter((k) => free[k] < need[k]);
}

/** Whether `need` fits in `free` on all three. */
export function fitsIn(free: RoomResources, need: RoomResources): boolean {
  return shortOf(free, need).length === 0;
}

const GiB = 1024 ** 3;
const WORDS: Record<ResourceKey, (n: number) => string> = {
  cpuMillis: (n) => `${(n / 1000).toFixed(2)} CPUs`,
  memoryBytes: (n) => `${(n / GiB).toFixed(1)} GiB of memory`,
  diskBytes: (n) => `${(n / GiB).toFixed(1)} GiB of node disk`,
};

/** The resources named by `keys` (all three where it names none), as a refusal says them. */
export function resourceWords(r: RoomResources, keys: ResourceKey[] = []): string {
  const said = (keys.length ? keys : KEYS).map((k) => WORDS[k](r[k]));
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}` : said[0];
}

/**
 * What a journey's replay pod asks beside its copy's own `cpu:` and
 * `memory:` (AFK-8179): its hand-back container, its compose container and
 * its forwarder to the gateway (AFK-9774), as the cell agent's `checkPod`
 * makes them.
 */
export const REPLAY_SIDECARS: RoomResources = { cpuMillis: 50 + 500 + 10, memoryBytes: 64 * 1024 ** 2 + 1024 ** 3 + 64 * 1024 ** 2, diskBytes: 0 };
