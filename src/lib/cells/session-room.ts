import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { getProduct } from "../store/bound/products";
import type { Product } from "../domain/products";
import { startWaitsForPods } from "./start-watch";
import { packs, type CellPools, type PoolView } from "./packing";
import type { RoomJob, SessionSize } from "./types";
import { aheadWords } from "../hold-words";
import { type CellView, type Placement, type Worker, jobOf, reportedHere, state, wakeWaiting, warmReady } from "./session-state";
import { MiB, SESSION_SIZES, doSizeIn, doesDoWork, roomNow, sessionCap, warmPoolSize } from "./session-sizes";
import { type RoomAsk, aheadOfNew, doRoomKept, dosAheadIn, pacedStart, podRank, startRoom } from "./session-queue";

/**
 * Sessions in cells: room and the hand-over (AFK-5965, out of `sessions.ts`):
 * the ready sweep's promise of room, a cell's pools, the hold on a session no
 * node can ever take, and the hand-over of a start to the scheduler, which
 * is the queue (AFK-2627). afk's own admission by its arithmetic of memory,
 * by budget or packed by node (AFK-1292), went once every cell placed its
 * sessions by Kubernetes (AFK-2631).
 */

/**
 * Whether a Do of this product would be admitted in its client's cell now:
 * the ready sweep's question on a hub. Asked for a queued Verify (AFK-4749),
 * it is whether the Verify would be: one takes a Do's size, but no Do
 * waiting in afk's queue is ahead of it.
 */
export async function roomForDo(productId: string, job: RoomJob = "do", todoId?: string): Promise<boolean> {
  const product = await getProduct(productId);
  const client = product ? await getClient(product.clientId) : null;
  if (!product || !client?.cellId) return false;
  return (await roomIn(client.cellId, product, state, job, todoId)) === null;
}

/**
 * The cell as `s` holds it, less the room handed to this todo's Do at its
 * Verify's verdict (AFK-6071), or null where none is: that room is the
 * Do's own, so its question doesn't count it as taken.
 */
function lessHanded(s: CellView, todoId: string | undefined): CellView | null {
  if (!todoId) return null;
  const key = promiseKey(todoId);
  if (!s.starting.get(key)?.verdict) return null;
  const starting = new Map(s.starting);
  starting.delete(key);
  return { ...s, starting };
}

/**
 * Why a session of this job and product doesn't fit in its client's cell as
 * `s` holds it, or null where it does: `startRoom`'s rule (AFK-5965), a
 * pods hold closing the cell as room does. `queue` where only a Do already
 * waiting in afk's queue holds it back (AFK-4059), or the reserve a cell
 * that can't grow keeps (AFK-10246), which closes it to Dos alone, as a
 * queued Do does: a Verify takes that room. `finish` where only the work
 * waiting for room holds a new Do back (AFK-4037), `room` otherwise, and
 * where the cell hasn't reported.
 */
async function roomIn(
  cellId: string,
  product: Pick<Product, "id" | "slug" | "clientId">,
  held: CellView,
  job: RoomJob,
  todoId?: string,
): Promise<"room" | "queue" | "finish" | null> {
  const handed = job === "do" || job === "verdict" || job === "incident" ? lessHanded(held, todoId) : null;
  const s = handed ?? held;
  const report = s.reports.get(cellId);
  if (!report) return "room";
  const ask = roomAsk(cellId, product.clientId, job);
  if (ask.job === "do" && !ask.verdict && !ask.incident && doRoomKept(report) !== null) ask.size = await doSizeIn(cellId, product.id, product.slug ?? null);
  const why = startRoom(ask, s);
  return why === "pods" ? "room" : why === "kept" ? "queue" : why;
}

/** The start a room question of the ready sweep's stands for (AFK-5965): none yet in the queue, so `startRoom` places it where the hand-over would. */
function roomAsk(cellId: string, clientId: string, job: RoomJob): RoomAsk {
  return {
    sessionId: "",
    cellId,
    clientId,
    job: job === "verify" ? "verify" : "do",
    ...(job === "new" ? { fresh: true } : {}),
    ...(job === "verdict" ? { verdict: true } : {}),
    ...(job === "incident" ? { incident: true } : {}),
  };
}

/**
 * Each cell's room as the ready sweep takes it once a tick (AFK-4939): what
 * every cell holds is read at the call, and each room question after it is
 * judged on that, with whatever has started there since, and on the cell as
 * it is now. Room that frees during the tick is left for the next one, while
 * a session taking room meanwhile, a hand Start or a conversation, still
 * holds the sweep back; each Do the sweep promises room spends it, by its
 * size or by one queue place. The first refusal in a cell closes it for the
 * rest of the tick, so no todo lower in the order takes room the one above
 * it was refused: top one or nothing. A Do refused only for a Do waiting in
 * afk's queue closes it to Dos alone, since a Verify goes ahead of that Do
 * (AFK-4749); a new Do held while work waits for room closes it to new Dos
 * alone (AFK-4037).
 */
export function roomsAtTick(): (productId: string, job?: RoomJob, todoId?: string) => Promise<boolean> {
  const at: CellView = {
    reports: new Map(state.reports),
    starting: new Map(state.starting),
    queued: new Map(state.queued),
    claiming: new Map(state.claiming),
    paced: state.paced,
    checkWaits: state.checkWaits,
    backPods: state.backPods,
    landingWaits: state.landingWaits,
  };
  const since = <V>(was: Map<string, V>, now: Map<string, V>) => new Map([...was, ...now]);
  const closed = new Map<string, "room" | "queue" | "finish">();
  return async (productId, job = "do", todoId) => {
    const product = await getProduct(productId);
    const client = product ? await getClient(product.clientId) : null;
    if (!product || !client?.cellId) return false;
    const cellId = client.cellId;
    const view: CellView = {
      reports: at.reports,
      starting: since(at.starting, state.starting),
      queued: since(at.queued, state.queued),
      claiming: since(at.claiming, state.claiming),
      paced: state.paced,
      checkWaits: state.checkWaits,
      backPods: state.backPods,
      landingWaits: state.landingWaits,
    };
    // A Do back for its verdict waits behind nothing in a Kubernetes-placed cell (AFK-6072), nor closes it; nor does an incident's (AFK-7391).
    // Only the pods its sessions namespace has left hold it (AFK-7831), and the starts ranked ahead of it waiting for one (AFK-7832).
    if ((job === "verdict" || job === "incident") && reportedHere(cellId)) {
      const ask = roomAsk(cellId, client.id, job);
      return startRoom(ask, view) === null && startRoom(ask) === null;
    }
    const shut = closed.get(cellId);
    if (shut === "room" || (shut === "queue" && job !== "verify") || (shut === "finish" && job === "new")) return false;
    const why = (await roomIn(cellId, product, view, job, todoId)) ?? (await roomIn(cellId, product, state, job, todoId));
    if (why) closed.set(cellId, why);
    return why === null;
  };
}

/** Give back the room promised a todo's Do, or its Verify (AFK-4723), whose revive or start didn't happen (AFK-4059). */
export function releaseDoRoom(todoId: string, job: "do" | "verify" = "do"): void {
  if (state.starting.delete(promiseKey(todoId, job))) wakeWaiting();
}

/** How long a promise of room lasts unclaimed (AFK-4059): past a start's way to its admit, short of holding room for one that failed. */
export const PROMISE_MS = 2 * 60_000;

/**
 * The `starting` key a promise of room is held under, beside the sessions
 * there. A Verify's is apart from its todo's Do's (AFK-4723), so a Do
 * revived by a message while its Verify starts keeps a promise of its own.
 */
const promiseKey = (todoId: string, job: "do" | "verify" = "do") => (job === "verify" ? `promise:verify:${todoId}` : `promise:${todoId}`);

/**
 * Hold a Do's room in its cell from the moment the ready sweep revives or
 * starts it (AFK-4059) until its own admit takes it over, or `PROMISE_MS`
 * has passed. The start reaches its admit only after its session is set up,
 * so without this the sweep's next start in the same tick read the room as
 * free and raced it there: a new Do could take the room an answered Do was
 * revived into. Held as a placement in `starting`, so every count of what a
 * cell holds counts it. Nothing where the product's client has no cell.
 */
export async function promiseDoRoom(productId: string, todoId: string, as: "do" | "verify" | "verdict" | "new" = "do"): Promise<void> {
  const product = await getProduct(productId);
  const client = product ? await getClient(product.clientId) : null;
  if (!product || !client?.cellId) return;
  const job = as === "verify" ? "verify" : "do";
  const key = promiseKey(todoId, job);
  // A Do revived for its Verify's verdict is handed over at once (AFK-6072), and the sweep's promise to it keeps it so.
  const handed = (as === "verdict" && reportedHere(client.cellId)) || (job === "do" && state.starting.get(key)?.verdict === true);
  const size = await doSizeIn(client.cellId, productId, product.slug ?? null);
  const promise: Placement = {
    sessionId: key,
    cellId: client.cellId,
    cellName: "",
    clientId: client.id,
    clientSlug: client.id,
    productId,
    productSlug: product.slug ?? null,
    // A Verify takes a Do's size (AFK-3977), and is no Do in its cell's queue.
    job,
    size,
    warm: null,
    todoId,
    // A new Do's start spends what its cell owes from the promise (AFK-8991), as `finishHolds` reads it.
    ...(as === "new" ? { fresh: true } : {}),
    ...(handed ? { verdict: true } : {}),
    ...(state.reports.get(client.cellId)?.budget.pools ? { pool: "burst" as const } : {}),
  };
  state.starting.set(key, promise);
  // Only this promise: a later one for the same todo keeps its own time.
  setTimeout(() => {
    if (state.starting.get(key) === promise && state.starting.delete(key)) wakeWaiting();
  }, PROMISE_MS).unref?.();
}

/** Whether the room a change Verify's round held is handed to this todo's Do and still unclaimed (AFK-6071). */
export function roomHandedTo(todoId: string): boolean {
  return state.starting.get(promiseKey(todoId))?.verdict === true;
}

/**
 * How many wait ahead of this product's next Do in its client's cell, where
 * that cell places by Kubernetes (AFK-2627): the queued card's "2 ahead".
 * Ahead of a new Do (AFK-4037), every session of the cell waiting for room.
 */
export async function dosAheadOf(productId: string, job: RoomJob = "do"): Promise<number | null> {
  const product = await getProduct(productId);
  const client = product ? await getClient(product.clientId) : null;
  if (!client?.cellId) return null;
  return job === "new" ? aheadOfNew(client.cellId) : dosAheadIn(client.cellId);
}

/**
 * Why no node of this product's cell can ever hold its Do, as `neverHeld`
 * says it, or null where one can (AFK-2509): the ready sweep fails such a Do
 * rather than holding it for room that never comes. The cell's row is read
 * only for its name in that line (AFK-4086), so a Do a node can hold costs
 * no statement: Activity's queued cards and the sweep's tick ask this of
 * every queued todo.
 */
export async function neverHoldsDo(productId: string): Promise<string | null> {
  const product = await getProduct(productId);
  const client = product ? await getClient(product.clientId) : null;
  if (!client?.cellId) return null;
  const size = await doSizeIn(client.cellId, productId, product?.slug ?? null);
  if (neverHeld(client.cellId, "", "do", size) === null) return null;
  const cell = await getCell(client.cellId);
  return neverHeld(client.cellId, cell?.name ?? "its cell", "do", size);
}

// ---------------------------------------------------------------------------
// A cell's pools (AFK-1292).

/**
 * A cell's pools as the hub sees them now, where it reports them: each node
 * it has holding what runs on it, and what is on no node yet (starting, and,
 * with `warm`, its unclaimed warm pods; with `queued`, the conversations
 * waiting for room) left to pack. Each pod costs its size and the cell's
 * per-pod overhead (AFK-1135).
 */
export function cellPools(cellId: string, opts: { warm?: boolean; queued?: boolean } = {}, s: CellView = state): CellPools | null {
  const report = s.reports.get(cellId);
  const reported = report?.budget.pools;
  if (!report || !reported) return null;
  const overhead = report.budget.overheadBytes ?? 0;
  const view = (r: { nodeBytes: number; mostNodes: number; nodes: string[] }): PoolView => ({
    nodeBytes: r.nodeBytes,
    mostNodes: r.mostNodes,
    onNodes: new Map(r.nodes.map((n) => [n, 0])),
    unplaced: [],
  });
  const pools: CellPools = { burst: view(reported.burst), ...(reported.steady ? { steady: view(reported.steady) } : {}) };
  const of = (pool: "burst" | "steady" | undefined) => (pool === "steady" && pools.steady ? pools.steady : pools.burst);
  const counted = new Set<string>();
  for (const x of report.sandboxes) {
    if (x.mode !== "Running") continue;
    counted.add(x.session);
    const pool = of(x.pool);
    const bytes = x.memoryBytes + overhead;
    if (x.node && pool.onNodes.has(x.node)) pool.onNodes.set(x.node, pool.onNodes.get(x.node)! + bytes);
    else pool.unplaced.push(bytes);
  }
  // A session claiming a warm pod (AFK-3956) takes that pod's room, counted
  // with the warm pods, by `warm` here or by the warm plan itself: counted
  // again as new room, it pushed its own pool out of the plan mid-claim.
  const claimed = opts.warm || opts.queued;
  for (const p of s.starting.values()) {
    if (p.cellId !== cellId || counted.has(p.sessionId)) continue;
    if (claimed && s.claiming.get(p.sessionId)?.cellId === cellId) continue;
    of(p.pool).unplaced.push(p.size.memoryBytes + overhead);
  }
  if (opts.warm) {
    for (const w of report.warm ?? []) for (let i = 0; i < w.total; i++) of("steady").unplaced.push(warmPoolSize(w.pool).memoryBytes + overhead);
  }
  if (opts.queued) {
    for (const q of s.queued.values()) if (q.cellId === cellId && !doesDoWork(q)) of("steady").unplaced.push(q.size.memoryBytes + overhead);
  }
  return pools;
}

/**
 * Which pool a session's pod is asked onto in its cell, where the cell
 * reports its pools: a Do the burst pool; a conversation the steady pool
 * while it packs there beside its sessions and warm pods, else the burst
 * pool, where its class preempts a Do where no node has room (AFK-2626).
 * Null where the cell reports no pools.
 */
export function placeByNode(cellId: string, w: Worker, size: SessionSize, s: CellView = state): "burst" | "steady" | null {
  const report = s.reports.get(cellId);
  const pools = cellPools(cellId, { warm: true }, s);
  if (!report || !pools) return null;
  if (doesDoWork(w) || !pools.steady) return "burst";
  return packs(pools.steady, [size.memoryBytes + (report.budget.overheadBytes ?? 0)]) ? "steady" : "burst";
}

/** Whether one node of the pool could ever hold a pod of these bytes (AFK-2509). */
export function everHolds(pool: PoolView | undefined, bytes: number): boolean {
  return Boolean(pool && pool.mostNodes > 0 && bytes <= pool.nodeBytes);
}

/**
 * Why no session's runner can start in a cell, or null where one can
 * (AFK-10743): its cluster drops a pod's image volume, the runner's tree
 * (`runnerTree` in `cell-agent/templates.mts`), as its probe found. A cell
 * whose probe couldn't say, or whose agent doesn't, holds nothing.
 */
export function noRunnerIn(cellId: string, cellName: string): string | null {
  if (state.clusters.get(cellId)?.imageVolumes !== false) return null;
  return `${cellName || "its cell"}'s cluster mounts no image volume, which a session's runner starts from, so no session starts there`;
}

/** Refuses a placement where its reporting cell's runner can't start (AFK-10743), not even into a warm pod, whose runner can't start either. */
function refuseNoRunner(p: Placement, report: unknown): void {
  const runner = report ? noRunnerIn(p.cellId, p.cellName) : null;
  if (runner) throw new Error(runner);
}

/**
 * Why no node of a cell can ever hold a session of this job and size, or null
 * where one can (AFK-2509): bigger than what the largest node its cluster
 * reported can give a pod, its live allocatable less its DaemonSets' requests
 * (AFK-6479) and the cluster's own workloads' that run there (AFK-10742), or, where those weren't read, a pod asking the node's whole
 * allocatable, which never fits beside them. A cell that also reports its
 * pools is judged by them too: bigger than any node of the pool it would run
 * on. With no node now, a cell that reports no pools is judged by the
 * largest node it last had (AFK-6680), which its pool will make again; one
 * never seen, by its whole memory. Where its cell clamps what it asks
 * (AFK-10860, {@link sessionCap}), none of that holds it: only a cap of
 * nothing does. First, a cell whose cluster mounts no image volume holds
 * none at all, whatever its cap (`noRunnerIn`, AFK-10743).
 */
export function neverHeld(cellId: string, cellName: string, w: Worker, size: SessionSize): string | null {
  if (!state.reports.has(cellId)) return null;
  return noRunnerIn(cellId, cellName) ?? ((sessionCap(cellId, w) ?? 0) > 0 ? null : heldNowhere(cellId, cellName, w, size));
}

/** Why no node of a cell can ever hold a session of this job and size, as {@link neverHeld} reads it before any clamp. */
function heldNowhere(cellId: string, cellName: string, w: Worker, size: SessionSize): string | null {
  const job = jobOf(w);
  const report = state.reports.get(cellId);
  if (!report) return null;
  const bytes = size.memoryBytes + (report.budget.overheadBytes ?? 0);
  const mib = (n: number) => `${Math.round(n / MiB)} MiB`;
  const reported = report.budget.pools;
  const live = roomNow(cellId, w, !reported);
  if (live) {
    const node = live.last ? `the largest node ${cellName} last had` : `the largest node of ${cellName}`;
    if (bytes > live.bytes) return `a ${job} session needs ${mib(bytes)}, more than ${node} holds (${mib(live.bytes)})`;
    if (!live.daemons && bytes >= live.bytes) return `a ${job} session needs ${mib(bytes)}, and ${node} holds ${mib(live.bytes)} in all, with nothing beside it`;
    if (!reported) return null;
  }
  if (!reported) {
    const { memoryBytes } = report.budget;
    return bytes > memoryBytes ? `a ${job} session needs ${mib(bytes)}, more than ${cellName}'s whole memory (${mib(memoryBytes)})` : null;
  }
  const empty = (r: { nodeBytes: number; mostNodes: number }): PoolView => ({ nodeBytes: r.nodeBytes, mostNodes: r.mostNodes, onNodes: new Map(), unplaced: [] });
  if (doesDoWork(w)) {
    if (!everHolds(empty(reported.burst), bytes)) return `a ${job} session needs ${mib(bytes)}, more than a node of ${cellName}'s pool holds (${mib(reported.burst.nodeBytes)})`;
    return null;
  }
  if ((reported.steady && everHolds(empty(reported.steady), bytes)) || everHolds(empty(reported.burst), bytes)) return null;
  return `a ${job} session needs ${mib(bytes)}, more than a node of any of ${cellName}'s pools holds`;
}

/**
 * How many Dos a cell runs at once when it is as big as it may grow (AFK-1445):
 * the Do pods that fit on its burst pool's nodes at its most nodes, or, on a
 * cell that reports no pools, its memory over a Do's size. The projection
 * schedules a hosted cell's work within it where the cell's record of Dos
 * waiting says nothing yet (AFK-7740). Null for a cell that has not reported.
 */
export function doSlots(cellId: string): number | null {
  const report = state.reports.get(cellId);
  if (!report) return null;
  const each = SESSION_SIZES.do.memoryBytes + (report.budget.overheadBytes ?? 0);
  const burst = report.budget.pools?.burst;
  if (!burst) return Math.max(0, Math.floor(report.budget.memoryBytes / each));
  return Math.max(0, burst.mostNodes) * Math.max(0, Math.floor(burst.nodeBytes / each));
}

/**
 * How long a session waits for room before its start fails, saying so, as
 * `AdmitTimedOut`, which the cell-start watch counts. Of 3,562 waits for room
 * in a cell that ended with the session running, the median took 1.3
 * minutes, the 99th percentile 24.4 and the longest 78.7 (session_events,
 * "waiting for room in" to the next status, 9 to 23 Nov 2026): six hours is
 * over four times the longest, so a start it fails is one no room was
 * coming for, rather than one behind a busy line.
 */
export const ADMIT_WAIT_MS = 6 * 3600_000;

/** Admission's wait ran out: a failed start the cell-start watch counts (AFK-4410). */
export class AdmitTimedOut extends Error {}

/** Its session ended before its runner said hello (AFK-7395): no failure of its cell's. */
export class StartEnded extends Error {}

/**
 * What a start races while it waits (AFK-7395): rejects once its session
 * ends, and never otherwise. Its own rejection is caught here, so an End
 * after the start is over troubles nobody.
 */
export function startEnded(signal: AbortSignal | undefined): Promise<never> {
  const ended = new Promise<never>((_, reject) => {
    const end = () => reject(new StartEnded("its session ended before its runner said hello"));
    if (signal?.aborted) end();
    else signal?.addEventListener("abort", end, { once: true });
  });
  ended.catch(() => {});
  return ended;
}

/**
 * Wait until its cell takes the session, then count it as starting there.
 * Says once that it is waiting in afk, naming the cell. A cell that hasn't
 * reported since this hub started is waited for too, since until it has,
 * its nodes are unknown.
 */
export async function admit(p: Placement, note?: (line: string) => void | Promise<void>, waitMs = ADMIT_WAIT_MS, ended?: AbortSignal): Promise<"warm" | "cold"> {
  try {
    return await admitting(p, note, waitMs, ended);
  } finally {
    if (state.queued.delete(p.sessionId)) wakeWaiting();
  }
}

async function admitting(p: Placement, note: ((line: string) => void | Promise<void>) | undefined, waitMs: number, ended: AbortSignal | undefined): Promise<"warm" | "cold"> {
  const until = Date.now() + waitMs;
  let said = false;
  // The room the ready sweep promised its Do (AFK-4059) is its own from here.
  // One handed its Verify's room (AFK-6071) waits behind no Do in afk's queue.
  const key = p.todoId ? promiseKey(p.todoId, p.job === "verify" ? "verify" : "do") : null;
  const handed = p.job === "do" && key !== null && state.starting.get(key)?.verdict === true;
  if (key) state.starting.delete(key);
  // And a Do back for its verdict is handed over at once (AFK-6072).
  if (handed) p.verdict = true;
  for (;;) {
    // Ended while it waited in afk's queue (AFK-7395): it leaves the queue, holding no Do behind it.
    if (ended?.aborted) throw new StartEnded("its session ended while it waited for room");
    const report = state.reports.get(p.cellId);
    refuseNoRunner(p, report);
    // A ready warm pod is room already held for it (AFK-966).
    if (report && warmReady(p)) {
      if (report.budget.pools) p.pool = report.budget.pools.steady ? "steady" : "burst";
      state.claiming.set(p.sessionId, p);
      state.starting.set(p.sessionId, p);
      return "warm";
    }
    // Never where no node ever can hold it (AFK-1292, AFK-2509, AFK-2854).
    const never = neverHeld(p.cellId, p.cellName, p, p.size);
    if (never) throw new Error(never);
    // The scheduler is the queue (AFK-2626, AFK-2627), and `startRoom` says
    // when a start is handed to it (AFK-5965). A conversation, a Verify
    // among them, goes at once: its class is above a Do's, so where no node
    // has room it preempts one, which P2 brings back. A pool with room takes
    // it; otherwise the Dos' pool. A Do goes with no arithmetic of afk's,
    // its pod then Pending for room; one back for its verdict or an
    // incident's outranks every Verify and Do Pending there, and evicts
    // nobody. Every start waits in afk while its client's sessions pods
    // would refuse it, since the quota refuses a pod before any class acts.
    const why = report ? startRoom(p) : "room";
    const podsFull = why === "pods";
    if (report && why === null) {
      if (report.budget.pools) p.pool = placeByNode(p.cellId, p, p.size) ?? "burst";
      state.starting.set(p.sessionId, p);
      if (p.job === "do" && p.fresh && !p.verdict && !p.incident) pacedStart(p.cellId);
      if (p.job === "do" && (!p.fresh || p.verdict || p.incident)) state.backPods!.set(p.sessionId, p.cellId);
      return "cold";
    }
    state.queued.set(p.sessionId, p);
    // A conversation or a role wake waiting for its client's pods counts toward
    // its cell's overdue starts (AFK-7832), as time waiting for a node does:
    // pods that stop coming free are an outage, and its pod is never asked for.
    if (podsFull && podRank(p) <= 1) startWaitsForPods(p.cellId, p.cellName, p.sessionId, Date.now(), p.job);
    if (!said) {
      said = true;
      // A new Do says how many wait for room ahead of it (AFK-4037).
      const ahead = p.fresh ? aheadOfNew(p.cellId, state, p.sessionId) : null;
      await note?.(ahead !== null ? aheadWords(p.cellName, ahead) : `waiting for room in ${p.cellName}`);
    }
    if (Date.now() > until) throw new AdmitTimedOut(`no room came free in ${p.cellName} in ${Math.round(waitMs / 3600_000)} h`);
    await new Promise<void>((resolve) => {
      // Never past the wait's own deadline, so a short wait ends at its bound.
      const timer = setTimeout(done, Math.min(5_000, Math.max(0, until - Date.now()) + 1));
      function done() {
        clearTimeout(timer);
        state.waiting.delete(done);
        ended?.removeEventListener("abort", done);
        resolve();
      }
      state.waiting.add(done);
      ended?.addEventListener("abort", done, { once: true });
    });
  }
}

/**
 * Wait for a cell's first report to this process (AFK-9050), where it holds
 * none yet: a start placed before it reads none of the cell's nodes, so it
 * would ask its job's default size, not a learned one, for as long as its
 * pod lives. Says once that it waits, naming the cell, and ends as the
 * hand-over's wait does: at `until`, or once its session ends.
 */
export async function cellReported(cellId: string, cellName: string, note: ((line: string) => void | Promise<void>) | undefined, until: number, ended?: AbortSignal): Promise<void> {
  let said = false;
  while (!state.reports.has(cellId)) {
    if (ended?.aborted) throw new StartEnded("its session ended while it waited for its cell to report");
    if (!said) {
      said = true;
      await note?.(`waiting for ${cellName} to report`);
    }
    if (Date.now() > until) throw new AdmitTimedOut(`${cellName} didn't report in ${Math.round(ADMIT_WAIT_MS / 3600_000)} h`);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, Math.min(5_000, Math.max(0, until - Date.now()) + 1));
      function done() {
        clearTimeout(timer);
        state.waiting.delete(done);
        ended?.removeEventListener("abort", done);
        resolve();
      }
      state.waiting.add(done);
      ended?.addEventListener("abort", done, { once: true });
    });
  }
}

/** A session that will not start after all: no longer counted against its cell. */
export function released(sessionId: string): void {
  state.claiming.delete(sessionId);
  state.backPods!.delete(sessionId);
  if (state.starting.delete(sessionId)) wakeWaiting();
}
