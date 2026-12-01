import { clientsOfCell, personStartsInCell } from "../store/bound/cells";
import { listProducts } from "../store/bound/products";
import { packs, type CellPools } from "./packing";
import type { SessionSize, WarmOrder } from "./types";
import { log } from "../log";
import { state } from "./session-state";
import { PRODUCT_SIZES, doesDoWork, podResources, warmPoolFor, warmPoolSize, warmSizeIn } from "./session-sizes";
import { cellUse } from "./session-queue";
import { cellPools } from "./session-room";

/**
 * Sessions in cells: warm pools (AFK-966; AFK-5965, out of `sessions.ts`):
 * each client's pools' size each poll, inside the cell's reserve, the pools
 * people started most sessions in first.
 */

// ---------------------------------------------------------------------------
// Warm pools (AFK-966).

/**
 * How many warm pods each of a cell's clients' pools keeps, as orders: one
 * per pool while they fit in the cell's reserve and in what its sessions,
 * and those waiting for room, leave of its budget. So a warm pod never keeps
 * a Do out (a Do never uses the reserve) and gives way to a conversation that
 * can't claim one. Every served client has a pool at the conversation size,
 * and one more for each of its products with a conversation size of its own;
 * an order of 0 empties a pool, and a pool no order names is removed.
 */
export function warmPlan(
  budget: { memoryBytes: number; reserveBytes: number; overheadBytes?: number },
  usedBytes: number,
  pools: { clientId: string; pool: string }[],
): { clientId: string; pool: string; replicas: number; size: SessionSize }[] {
  let room = Math.min(budget.reserveBytes, budget.memoryBytes - usedBytes);
  const overhead = budget.overheadBytes ?? 0;
  return pools.map((p) => {
    const size = warmPoolSize(p.pool);
    const replicas = size.memoryBytes + overhead <= room ? 1 : 0;
    room -= replicas * (size.memoryBytes + overhead);
    return { ...p, replicas, size };
  });
}

/**
 * Warm orders where the cell reports its pools (AFK-1292): one per pool while
 * it packs onto the steady pool (the cell's pool where it has none) beside
 * the sessions there and those waiting for room, and the warm pods together
 * stay inside the reserve, the room a Do leaves for conversations.
 */
export function warmPlanByNode(
  budget: { reserveBytes: number; overheadBytes?: number },
  cellPools: CellPools,
  pools: { clientId: string; pool: string }[],
): { clientId: string; pool: string; replicas: number; size: SessionSize }[] {
  const target = cellPools.steady ?? cellPools.burst;
  const overhead = budget.overheadBytes ?? 0;
  const held: number[] = [];
  let room = budget.reserveBytes;
  return pools.map((p) => {
    const size = warmPoolSize(p.pool);
    const bytes = size.memoryBytes + overhead;
    const replicas = bytes <= room && packs(target, [...held, bytes]) ? 1 : 0;
    if (replicas) {
      held.push(bytes);
      room -= bytes;
    }
    return { ...p, replicas, size };
  });
}

/** How far back the warm plan counts a person's starts (AFK-4344): a week, so each weekday's habits count. */
export const WARM_USE_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** How long a cell's count of those starts is used before it is read again. */
const WARM_USE_TTL_MS = 5 * 60_000;

/**
 * Sessions a person started in a cell over the window, by warm pool
 * (AFK-4344): each counted in the pool it would claim from now, so the plan
 * follows a product's size as the hub's values give it today. Read at most
 * every few minutes; a read that fails keeps the last count it had.
 */
async function warmUseIn(cellId: string, now = Date.now()): Promise<Map<string, number>> {
  // A state from before AFK-4344, kept across a dev reload, has none yet.
  const warmUses = (state.warmUses ??= new Map());
  const kept = warmUses.get(cellId);
  if (kept && now - kept.at < WARM_USE_TTL_MS) return kept.uses;
  try {
    const uses = new Map<string, number>();
    for (const r of await personStartsInCell(cellId, new Date(now - WARM_USE_WINDOW_MS).toISOString())) {
      const key = `${r.clientId}/${warmPoolFor("explore", r.productSlug)}`;
      uses.set(key, (uses.get(key) ?? 0) + r.starts);
    }
    warmUses.set(cellId, { at: now, uses });
    return uses;
  } catch (e) {
    if (!kept) throw e;
    log.warn("cells", `${cellId}: warm pools ordered by the last count of people's starts: ${(e as Error).message}`);
    return kept.uses;
  }
}

/**
 * The pools a warm plan may give a pod (AFK-4344), busiest first by the
 * sessions people started in each, ties in the order given; and those no
 * person started a session in, which get none, leaving their room for cold
 * starts.
 */
export function byPersonUse<P extends { clientId: string; pool: string }>(pools: P[], uses: Map<string, number>): { used: P[]; unused: P[] } {
  const use = (p: P) => uses.get(`${p.clientId}/${p.pool}`) ?? 0;
  const used = pools.filter((p) => use(p) > 0).sort((a, b) => use(b) - use(a));
  return { used, unused: pools.filter((p) => use(p) === 0) };
}

/** This poll's warm pool orders for a cell, or none where it hasn't reported its sessions or names no images. */
export async function warmOrders(cellId: string): Promise<WarmOrder[] | undefined> {
  const report = state.reports.get(cellId);
  if (!report) return undefined;
  let images: CellImages;
  try {
    images = cellImages();
  } catch {
    return undefined;
  }
  const clients = await clientsOfCell(cellId);
  const served = new Set(clients.map((c) => c.id));
  const own = (await listProducts()).filter((p) => served.has(p.clientId) && p.status !== "archived" && PRODUCT_SIZES[p.slug]?.conversation);
  const { used: pools, unused } = byPersonUse(
    clients.flatMap((c) => [
      { clientId: c.id, pool: "warm-conversation" },
      ...own.filter((p) => p.clientId === c.id).map((p) => ({ clientId: c.id, pool: warmPoolFor("explore", p.slug)! })),
    ]),
    await warmUseIn(cellId),
  );
  const byNode = cellPools(cellId, { queued: true });
  let plan: ReturnType<typeof warmPlan>;
  if (byNode) plan = warmPlanByNode(report.budget, byNode, pools);
  else {
    let used = cellUse(cellId).memoryBytes;
    for (const q of state.queued.values()) if (q.cellId === cellId && !doesDoWork(q)) used += q.size.memoryBytes + (report.budget.overheadBytes ?? 0);
    // A claiming session's room is the warm pod's, which the plan holds (AFK-3956).
    for (const c of state.claiming.values()) if (c.cellId === cellId && state.starting.has(c.sessionId)) used -= c.size.memoryBytes + (report.budget.overheadBytes ?? 0);
    plan = warmPlan(report.budget, used, pools);
  }
  // A pool nobody started a session in over the window is ordered to none.
  plan = [...plan, ...unused.map((p) => ({ ...p, replicas: 0, size: warmPoolSize(p.pool) }))];
  // A pool a claim is in flight on keeps its pod until the claim binds or
  // fails (AFK-3956): ordered to none, its unclaimed pod went, and the claim
  // with it.
  const inFlight = new Set<string>();
  for (const c of state.claiming.values()) if (c.cellId === cellId && c.warm) inFlight.add(`${c.clientId}/${c.warm}`);
  // A warm pod asks at most what a conversation may (AFK-10860), its limit a node's (AFK-11778).
  return plan.map((w) => {
    const size = warmSizeIn(cellId, w.pool);
    return {
      clientId: w.clientId,
      pool: w.pool,
      replicas: inFlight.has(`${w.clientId}/${w.pool}`) ? Math.max(1, w.replicas) : w.replicas,
      runnerImage: images.runner,
      toolchain: images.toolchain,
      resources: podResources(size),
      memoryBytes: size.memoryBytes,
    };
  });
}

/** The default toolchain and runner a cell's sessions run, as the hub's values name them in the cell's Zot. */
export interface CellImages {
  runner: string;
  toolchain: { image: string; uid: number; gid: number; path: string; musl?: boolean };
}

export function cellImages(): CellImages {
  const runner = process.env.AFK_CELL_RUNNER_IMAGE?.trim();
  const toolchain = process.env.AFK_CELL_TOOLCHAIN?.trim();
  if (!runner || !toolchain) throw new Error("this hub names no runner or toolchain image for its cells (cells.sessions in its values)");
  return { runner, toolchain: JSON.parse(toolchain) as CellImages["toolchain"] };
}
