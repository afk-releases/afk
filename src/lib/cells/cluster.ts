import { objectOf, readFields, type Fields } from "@/lib/wire-read";
import { MOVE_MARGIN, MOVE_STEP_BYTES } from "./moves";
import type { CellCluster, CellClusterNode, CellPoolsReport, CellResized, ResizeOutcome } from "./types";

/**
 * What each cell's cluster can do (AFK-2628). Its agent reads it at each
 * hello: the Kubernetes version, the nodes its sessions may run on with
 * their live allocatable, and what a small probe pod found of swap, Memory
 * QoS throttling and resizing in place. The hub keeps it on the cell
 * (`cells.capabilities`) and shows it on Settings › Cells. Under a cell's
 * Kubernetes placement, a session's memory limit is the largest node its
 * pool has now, and a session past its request grows where it is, where the
 * cluster can resize in place: the hub asks, and the kubelet judges room.
 */

const GiB = 1024 ** 3;
const NODE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const bytes = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const counted = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
const flag = (v: unknown) => (typeof v === "boolean" ? v : null);

const CLUSTER_NODE = {
  name: (v) => (typeof v === "string" && NODE.test(v) ? v : ""),
  pool: (v): CellClusterNode["pool"] => (v === "steady" ? "steady" : "burst"),
  kubelet: (v) => (typeof v === "string" && /^v?\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(v) ? v : null),
  capacityBytes: bytes,
  allocatableBytes: bytes,
  daemonBytes: counted,
  workloadBytes: counted,
  allocatableMillis: counted,
  daemonMillis: counted,
  workloadMillis: counted,
  swapBytes: bytes,
  kernel: (v) => (typeof v === "string" && /^\d+\.\d+[\w.+~-]{0,60}$/.test(v) ? v : undefined),
} satisfies Fields<CellClusterNode>;

/**
 * The most nodes a hello's cluster is read with (AFK-8992): Kubernetes'
 * documented most nodes a cluster supports ("Considerations for large
 * clusters", 5,000), a bound afk doesn't set, so a real cell's list is never
 * cut. 5,000 entries come to about 1 to 2.7 MiB, inside the hello's
 * `MACHINE_BODY_MAX`.
 */
export const CLUSTER_NODES_MAX = 5_000;

const CLUSTER = {
  version: (v) => (typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v) ? v : null),
  nodes: (v) =>
    (Array.isArray(v) ? v : [])
      .filter((n) => objectOf(n))
      .slice(0, CLUSTER_NODES_MAX)
      .map((n) => readFields(CLUSTER_NODE, n))
      .filter((n) => n.name),
  swap: (v) => (v === "limited" || v === "none" ? v : null),
  throttling: flag,
  resize: flag,
  peaks: (v) => (v === undefined ? undefined : flag(v)),
  imageVolumes: (v) => (v === undefined ? undefined : flag(v)),
  unread: (v) => (typeof v === "string" && v ? v.replace(/\s+/g, " ").slice(0, 200) : null),
  at: (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : new Date().toISOString()),
  // The hub's own (AFK-6680): whatever an agent says of it is dropped.
  lastRoom: () => undefined,
} satisfies Fields<CellCluster>;

/**
 * A hello's cluster, read through {@link CLUSTER}: undefined where the agent
 * sent no key at all (one from before, whose last report is kept), null
 * where it sent null (not read yet).
 */
export function readCellCluster(v: unknown): CellCluster | null | undefined {
  if (v === undefined) return undefined;
  const c = objectOf(v);
  return c ? readFields(CLUSTER, c) : null;
}

const RESIZE_OUTCOMES: readonly ResizeOutcome[] = ["applied", "deferred", "infeasible", "failed"];

const RESIZED = {
  key: (v) => (typeof v === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(v) ? v : ""),
  session: (v) => (typeof v === "string" && /^[0-9a-f-]{36}$/.test(v) ? v : ""),
  memoryBytes: bytes,
  outcome: (v) => (RESIZE_OUTCOMES.includes(v as ResizeOutcome) ? (v as ResizeOutcome) : ("" as ResizeOutcome)),
  detail: (v) => (typeof v === "string" && v ? v.replace(/\s+/g, " ").slice(0, 200) : undefined),
} satisfies Fields<CellResized>;

/** The outcomes of resizes a poll carries (AFK-2628): only whole ones, at most 100. */
export function readResized(v: unknown): CellResized[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  return v
    .filter((r) => objectOf(r))
    .map((r) => readFields(RESIZED, r))
    .filter((r) => r.key && r.session && r.memoryBytes > 0 && r.outcome)
    .slice(0, 100);
}

/**
 * What a node of these pools can give one session's pod now (AFK-2628,
 * AFK-6479): the most of its nodes' live allocatable, less what the
 * DaemonSets on each node request, and what the cluster's own workloads that
 * could run there request (AFK-10742). `daemons` is false where any of those
 * nodes came without its DaemonSets read, as from a fence that doesn't yet
 * grant the read: its figure is then the whole allocatable, which no pod is
 * ever given. Null where none of them has a node now, as a pool that scales
 * from zero hasn't, so the chart's size stands.
 */
export function liveRoom(cluster: CellCluster | null | undefined, pools: CellClusterNode["pool"][]): { bytes: number; daemons: boolean } | null {
  const nodes = (cluster?.nodes ?? []).filter((n) => pools.includes(n.pool) && n.allocatableBytes > 0);
  if (nodes.length === 0) return null;
  return {
    bytes: Math.max(...nodes.map((n) => Math.max(0, n.allocatableBytes - (n.daemonBytes ?? 0) - (n.workloadBytes ?? 0)))),
    daemons: nodes.every((n) => n.daemonBytes !== undefined),
  };
}

/**
 * The CPU a node of these pools can give one session's pod now (AFK-13336),
 * in millicores, as {@link liveRoom} reads memory: the most of its nodes'
 * allocatable less what the DaemonSets and the cluster's own workloads
 * request there. Null where none of them has a node now, or any came
 * without its allocatable CPU or its DaemonSets' read, as from an agent
 * before, so what a pod can get isn't known.
 */
export function liveCpuRoom(cluster: CellCluster | null | undefined, pools: CellClusterNode["pool"][]): number | null {
  const nodes = (cluster?.nodes ?? []).filter((n) => pools.includes(n.pool) && n.allocatableBytes > 0);
  if (nodes.length === 0 || nodes.some((n) => n.allocatableMillis === undefined || n.daemonMillis === undefined)) return null;
  return Math.max(...nodes.map((n) => Math.max(0, (n.allocatableMillis ?? 0) - (n.daemonMillis ?? 0) - (n.workloadMillis ?? 0))));
}

/**
 * A hello's cluster with the room its pools' nodes last gave (AFK-6680): a
 * pool with a node now says it afresh, replacing what was kept, so a pool
 * moved to smaller nodes is read by its next node; a pool with none keeps
 * what the hub last saw of it.
 */
export function keptRoom(now: CellCluster | null | undefined, was: CellCluster | null | undefined): CellCluster | null | undefined {
  if (!now) return now;
  const kept: NonNullable<CellCluster["lastRoom"]> = {};
  for (const pool of ["burst", "steady"] as const) {
    const room = liveRoom(now, [pool]) ?? was?.lastRoom?.[pool];
    if (room) kept[pool] = { bytes: room.bytes, daemons: room.daemons };
  }
  const out = { ...now };
  delete out.lastRoom;
  return Object.keys(kept).length > 0 ? { ...out, lastRoom: kept } : out;
}

/**
 * What a node of these pools gave a session's pod when the hub last saw one
 * (AFK-6680), where none of them has a node now: the largest such, or null
 * where the hub has seen none.
 */
export function lastRoom(cluster: CellCluster | null | undefined, pools: CellClusterNode["pool"][]): { bytes: number; daemons: boolean } | null {
  const rooms = pools.flatMap((p) => cluster?.lastRoom?.[p] ?? []);
  if (rooms.length === 0) return null;
  return rooms.reduce((a, b) => (b.bytes > a.bytes ? b : a));
}

/**
 * What a session past its request asks to grow to where it is (AFK-2628):
 * what it holds now, times {@link MOVE_MARGIN}, in whole
 * {@link MOVE_STEP_BYTES}, as a move raises it, never past its limit. Null
 * where it holds no more than its request, or there is no more to ask.
 */
export function grownBytes(useBytes: number, requestBytes: number, limitBytes: number | null): number | null {
  if (useBytes <= requestBytes) return null;
  const raised = Math.ceil((useBytes * MOVE_MARGIN) / MOVE_STEP_BYTES) * MOVE_STEP_BYTES;
  const capped = limitBytes ? Math.min(raised, limitBytes) : raised;
  return capped > requestBytes ? capped : null;
}

/** A size as the row says it: whole GiB where it is one, else to one place. */
function gib(b: number): string {
  const g = b / GiB;
  return `${Number.isInteger(Math.round(g * 10) / 10) ? Math.round(g) : g.toFixed(1)} GiB`;
}

/**
 * One pool's nodes as the row says them: "nodes of 12 GiB, 2 of up to 4"
 * where the chart bounds the pool, else "1 node of 7.2 GiB".
 */
function nodesWords(nodes: CellClusterNode[], most: number | null, kind: string): string | null {
  const noun = (n: number) => `${kind}node${n === 1 ? "" : "s"}`;
  if (nodes.length === 0) return most ? `no ${noun(2)} yet, up to ${most}` : null;
  const sizes = nodes.map((n) => n.allocatableBytes);
  const [lo, hi] = [Math.min(...sizes), Math.max(...sizes)];
  const size = hi - lo < GiB / 10 ? gib(hi) : `${gib(lo).replace(" GiB", "")}–${gib(hi)}`;
  return most ? `${noun(2)} of ${size}, ${nodes.length} of up to ${most}` : `${nodes.length} ${noun(nodes.length)} of ${size}`;
}

/** What the probe found of a cluster's memory and its image volumes (AFK-10743), as the cluster line words each: nothing where it couldn't say. */
function capabilityWords(c: CellCluster): string[] {
  const words: string[] = [];
  if (c.swap !== null) words.push(c.swap === "limited" ? "limited swap" : "no swap");
  if (c.throttling !== null) words.push(c.throttling ? "throttling" : "no throttling");
  if (c.peaks === false) words.push("memory peaks sampled every 10 s");
  if (c.imageVolumes === false) words.push("no image volumes, so no session starts here");
  return words;
}

/**
 * The Cells card's *This cluster* row (AFK-2628, the plan's *Screens*): e.g.
 * "Kubernetes 1.36 · resize in place · no swap · no throttling · nodes of
 * 12 GiB, 2 of up to 4". What the probe couldn't say is left out, and the
 * reason follows the line. What each node holds back (capacity less
 * allocatable) stands in for the eviction thresholds, which aren't read.
 */
export function clusterLine(c: CellCluster, pools?: CellPoolsReport | null): string {
  const parts: string[] = [];
  const minor = c.version?.split(".").slice(0, 2).join(".");
  parts.push(minor ? `Kubernetes ${minor}` : "Kubernetes version unknown");
  if (c.resize !== null) parts.push(c.resize ? "resize in place" : "no resize in place");
  parts.push(...capabilityWords(c));
  const burst = c.nodes.filter((n) => n.pool === "burst");
  const steady = c.nodes.filter((n) => n.pool === "steady");
  const b = nodesWords(burst, pools?.burst.mostNodes ?? null, "");
  if (b) parts.push(b);
  const s = nodesWords(steady, pools?.steady?.mostNodes ?? null, "steady ");
  if (s) parts.push(s);
  const held = c.nodes.map((n) => n.capacityBytes - n.allocatableBytes).filter((h) => h > 0);
  if (held.length > 0) parts.push(`${gib(Math.max(...held))} held back a node`);
  const line = parts.join(" · ");
  return c.unread && (c.resize === null || c.swap === null || c.throttling === null) ? `${line}. The rest wasn't read: ${c.unread}` : line;
}

// ---------------------------------------------------------------------------
// What each session holds now (AFK-2628), from its runner's samples.

/** A use older than this says nothing: its runner has stopped reporting. */
export const USE_FRESH_MS = 3 * 60_000;

const g = globalThis as unknown as { __afkSessionUse?: Map<string, { bytes: number; at: number }> };
const use = (g.__afkSessionUse ??= new Map());

/** A runner's latest cgroup reading for its session, as its report carries it (`memory.current`). */
export function noteSessionUse(sessionId: string, bytes: number, at = Date.now(), now = Date.now()): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  use.set(sessionId, { bytes, at });
  // A session whose runner stopped reporting is dropped here too, so the map holds only live sessions.
  for (const [id, u] of use) if (now - u.at > USE_FRESH_MS) use.delete(id);
}

/** What a session's container held at its last sample, where that is fresh; null otherwise. */
export function sessionUse(sessionId: string, now = Date.now()): number | null {
  const u = use.get(sessionId);
  if (!u) return null;
  if (now - u.at > USE_FRESH_MS) {
    use.delete(sessionId);
    return null;
  }
  return u.bytes;
}
