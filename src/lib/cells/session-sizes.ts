import { clientsOfCell, getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession, sessionMovedBytes, sessionPreemptions } from "../store/bound/sessions";
import { verificationOfSession } from "../store/bound/verifications";
import { isCodebasePass, type HarnessSession } from "../domain/sessions";
import { learnedSize, type LearnedSize } from "./learned-sizes";
import { lastRoom, liveCpuRoom, liveRoom } from "./cluster";
import type { CellClusterNode, CellSessionReport, SessionSize } from "./types";
import { log } from "../log";
import { type Placement, type Worker, freshTodo, jobOf, learnedPercentileOf, reportedHere, state } from "./session-state";

/**
 * Sessions in cells: a session's size and where it runs (AFK-5965, out of
 * `sessions.ts`): the sizes by job and product, the learned size of a Do,
 * a warm pool's size, a pod's resources, the client and product a session
 * runs for, and the largest a cell can give a pod.
 */

// ---------------------------------------------------------------------------
// Sizes, from AFK-739's record.

const GiB = 1024 ** 3;

export const MiB = 1024 ** 2;

/**
 * Per job, from AFK-739's `resource_use` on the real board, 12–14 Oct 2026
 * (the capacity reading in *Cells* has the figures). A Do's peak there was
 * its whole tree on an 18-core Mac, vitest at a worker per core; its pod's
 * CPU limit holds vitest to that many workers (`availableParallelism`
 * follows `cpu.max`), which is most of where that peak went: afk's own suite
 * at two workers fits the lander's 4 GiB check (AFK-913), and 4.5 GiB is that
 * and the CLI. Explorations, passes and roles sat under 0.9 GB at p95, and
 * 1.5 GiB leaves their browser room. A product gets a size of its own only
 * where the record shows it needs one.
 */
export const SESSION_SIZES = {
  do: { cpuRequestMillis: 250, cpuLimitMillis: 2000, memoryBytes: 4608 * MiB },
  conversation: { cpuRequestMillis: 100, cpuLimitMillis: 1000, memoryBytes: 1536 * MiB },
} as const satisfies Record<string, SessionSize>;

/**
 * Products whose own record needs more, by slug: an installation's tuning,
 * not afk's, so it comes from `AFK_PRODUCT_SESSION_SIZES` in the hub's values
 * (AFK-1051), JSON shaped as this is, e.g. `{"shop": {"do": {"cpuRequestMillis":
 * 500, "cpuLimitMillis": 4000, "memoryBytes": 12884901888}}}`. Unset or
 * unreadable, every product takes {@link SESSION_SIZES}.
 */
type ProductSizes = Record<string, Partial<Record<"do" | "conversation", SessionSize>>>;

export function parseProductSizes(raw: string | undefined): ProductSizes {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    const out: ProductSizes = {};
    for (const [slug, kinds] of Object.entries(parsed as Record<string, unknown>)) {
      if (!kinds || typeof kinds !== "object") continue;
      for (const kind of ["do", "conversation"] as const) {
        const size = (kinds as Record<string, unknown>)[kind] as Partial<SessionSize> | undefined;
        if (
          size &&
          [size.cpuRequestMillis, size.cpuLimitMillis, size.memoryBytes].every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
        ) {
          (out[slug] ??= {})[kind] = size as SessionSize;
        }
      }
    }
    return out;
  } catch (e) {
    log.warn("cells", `AFK_PRODUCT_SESSION_SIZES is unreadable (${(e as Error).message}), so every product takes the default sizes`);
    return {};
  }
}

export const PRODUCT_SIZES: ProductSizes = parseProductSizes(process.env.AFK_PRODUCT_SESSION_SIZES);

/**
 * Whether a session does a Do's work in its pod (AFK-3977): a Do, a Verify,
 * which clones, installs and runs the change's tests as its Do did, and a
 * codebase pass, whose clone walk installs and typechecks a fresh clone
 * (AFK-4571). Each takes the Do's size, starts cold on its product's
 * toolchain and is admitted as a Do for memory and pool; counts of Dos
 * (queue depth, the Do quota) stay Dos alone.
 */
export function doesDoWork(w: Worker): boolean {
  if (typeof w !== "string" && w.codebasePass) return true;
  const job = jobOf(w);
  return job === "do" || job === "verify";
}

/** The pools a session of this job runs on: the burst pool for a Do's work, either for a conversation (AFK-1292). */
function poolsOf(w: Worker): CellClusterNode["pool"][] {
  return doesDoWork(w) ? ["burst"] : ["burst", "steady"];
}

/** The size kind a session takes. */
export function sizeKind(w: Worker): "do" | "conversation" {
  return doesDoWork(w) ? "do" : "conversation";
}

/**
 * What a session asks of a cell that admits (not by Kubernetes): memory
 * requested at its limit. The cell's quota counts limits, so a size whose
 * limit is above its request is admitted at its limit (AFK-4339): admitted at
 * its request, the hub saw room the quota refused, and the pod's start failed
 * after 20 minutes rather than waiting for room.
 */
export function sizeFor(w: Worker, productSlug: string | null): SessionSize {
  const kind = sizeKind(w);
  const { memoryLimitBytes, ...size }: SessionSize = (productSlug ? PRODUCT_SIZES[productSlug]?.[kind] : undefined) ?? SESSION_SIZES[kind];
  return { ...size, memoryBytes: Math.max(size.memoryBytes, memoryLimitBytes ?? 0) };
}

/**
 * What a session of this product and job asks of a cell that places by
 * Kubernetes (AFK-2625): its product's learned reading, never below the
 * installation's size for it, which is a floor there; the job's default
 * where too few recent lives read.
 * A codebase pass asks a Do's reading (AFK-4571), whose work its clone walk is.
 * The reading is at the percentile its cell names, p95 where it names none (AFK-13695).
 */
export async function learnedSizeFor(w: Worker, productId: string | null, productSlug: string | null, percentile?: number): Promise<LearnedSize> {
  const kind = sizeKind(w);
  const reads = typeof w !== "string" && w.codebasePass ? "do" : jobOf(w);
  return learnedSize(productId, reads, SESSION_SIZES[kind], (productSlug ? PRODUCT_SIZES[productSlug]?.[kind] : undefined) ?? null, { percentile });
}

/** What a Do of this product asks of its cell now: learned (AFK-2625) once the cell has reported, clamped at what it can get (AFK-10860), today's size before. */
export async function doSizeIn(cellId: string, productId: string, productSlug: string | null): Promise<SessionSize> {
  return reportedHere(cellId) ? clampedSize(cellId, "do", (await learnedSizeFor("do", productId, productSlug, learnedPercentileOf(cellId))).size) : sizeFor("do", productSlug);
}

/**
 * The warm pool a conversation of this product claims from (AFK-966): its
 * client's one for the conversation size, or the product's own where its
 * record gave it a size of its own. A Do has none, nor a Verify or a codebase
 * pass: each starts cold.
 */
export function warmPoolFor(w: Worker, productSlug: string | null): string | null {
  if (doesDoWork(w)) return null;
  return productSlug && PRODUCT_SIZES[productSlug]?.conversation ? `warm-conversation-${productSlug}` : "warm-conversation";
}

/**
 * A placement as this start takes it (AFK-4344): a warm pod only where a
 * person waits on the start. A role's wake, a route, a rest or a Do's
 * opening line starts cold, and leaves the ready pod to the next person.
 */
export function forStart(p: Placement, person: boolean): Placement {
  return person ? { ...p, person: true } : { ...p, warm: null };
}

/** The size of a warm pool's pods, by its name. */
export function warmPoolSize(pool: string): SessionSize {
  const slug = pool.startsWith("warm-conversation-") ? pool.slice("warm-conversation-".length) : null;
  return sizeFor("explore", slug);
}

/**
 * A warm pool's pods as a cell asks them (AFK-11778): the pool's size, and on
 * a cell that places by Kubernetes a request at most what a conversation may
 * ask there (AFK-10860) and a limit of {@link warmLimitBytes}, so a session
 * that claims one isn't killed at its request while its node has room.
 */
export function warmSizeIn(cellId: string, pool: string): SessionSize {
  const size = warmPoolSize(pool);
  if (!reportedHere(cellId)) return size;
  const limit = warmLimitBytes(cellId);
  return clampedSize(cellId, "explore", limit !== null && limit > size.memoryBytes ? { ...size, memoryLimitBytes: limit } : size);
}

/**
 * A warm pod's memory limit on a cell that places by Kubernetes (AFK-11778):
 * {@link nodeShapeBytes} of the pool its pods run on, the steady pool where
 * the cell has one, as the warm plan packs them. Null where the cell hasn't
 * reported.
 */
export function warmLimitBytes(cellId: string): number | null {
  const steady = state.reports.get(cellId)?.budget.pools?.steady;
  return nodeShapeBytes(cellId, [steady && steady.mostNodes > 0 ? "steady" : "burst"]);
}

/**
 * A cold session's memory limit on a cell that places by Kubernetes
 * (AFK-11778): {@link nodeShapeBytes} of the pools it runs on, the burst pool
 * for a Do's work and the larger of the two for a conversation, so no limit
 * kills what its node could hold. Null where the cell hasn't reported.
 */
export function nodeLimitBytes(cellId: string, w: Worker): number | null {
  return nodeShapeBytes(cellId, poolsOf(w));
}

/**
 * What a node of these pools holds for a pod, from a figure that moves only
 * with the nodes' shape (AFK-11778): the node the chart sizes the largest of
 * them at, else their largest node's allocatable less its DaemonSets, else
 * the cell's budget; less the overhead, in whole MiB as a pod writes it.
 * Not {@link largestHeld}'s live room, which the cluster's own workloads
 * move: a limit is a kill line and the scheduler places by requests, and a
 * warm pool's limit that moved would rewrite its template, which replaces
 * its ready pod. Null where the cell hasn't reported.
 */
function nodeShapeBytes(cellId: string, named: CellClusterNode["pool"][]): number | null {
  const report = state.reports.get(cellId);
  if (!report) return null;
  const { overheadBytes = 0, pools } = report.budget;
  const nodes = (state.clusters.get(cellId)?.nodes ?? []).filter((n) => named.includes(n.pool) && n.allocatableBytes > 0);
  const sized = pools ? named.map((n) => pools[n]).filter((p) => p !== undefined) : [];
  const grown = sized.filter((p) => p.mostNodes > 0);
  const node = pools
    ? Math.max(...(grown.length > 0 ? grown : sized).map((p) => p.nodeBytes))
    : nodes.length > 0
      ? Math.max(...nodes.map((n) => n.allocatableBytes - (n.daemonBytes ?? 0)))
      : report.budget.memoryBytes;
  return Math.floor((node - overheadBytes) / MiB) * MiB;
}

/** As a pod names it. */
export function podResources(size: SessionSize): { requests: Record<string, string>; limits: Record<string, string> } {
  const mi = (bytes: number) => `${Math.round(bytes / MiB)}Mi`;
  return {
    requests: { cpu: `${size.cpuRequestMillis}m`, memory: mi(size.memoryBytes) },
    limits: { cpu: `${size.cpuLimitMillis}m`, memory: mi(Math.max(size.memoryBytes, size.memoryLimitBytes ?? 0)) },
  };
}

/** The product a session is on, where it is on one: its own, or its todo's. */
async function productOf(row: HarnessSession): Promise<string | null> {
  if (row.altitude === "product") return row.attachId;
  if (row.altitude === "todo") return (await getTodo(row.attachId))?.productId ?? null;
  return null;
}

/** The client a session works for: its product's, or the client it is on. */
export async function clientOf(row: HarnessSession): Promise<{ clientId: string | null; productId: string | null; productSlug: string | null }> {
  const productId = await productOf(row);
  if (productId) {
    const product = await getProduct(productId);
    return { clientId: product?.clientId ?? null, productId, productSlug: product?.slug ?? null };
  }
  return { clientId: row.altitude === "client" ? row.attachId : null, productId: null, productSlug: null };
}

/** Where a session runs: the cell that serves its client. Throws, saying why, where no cell does. */
export async function placementOf(sessionId: string): Promise<Placement> {
  const row = await getSession(sessionId);
  if (!row) throw new Error(`no session ${sessionId}`);
  const { clientId, productId, productSlug } = await clientOf(row);
  if (!clientId) throw new Error("this session works for no client, so no cell can run it");
  const client = await getClient(clientId);
  if (!client) throw new Error(`no client ${clientId}`);
  if (!client.cellId) throw new Error(`${client.name} is served by no cell yet, so its sessions can't run on this hub: choose its cell on its Overview`);
  const cell = await getCell(client.cellId);
  const served = (await clientsOfCell(client.cellId)).find((c) => c.id === clientId);
  // Under the cell's Kubernetes placement (AFK-2625), it asks its product's
  // learned size, limited at its pool's node size; before its cell has
  // reported, today's.
  // A codebase pass is sized and admitted as a Do (AFK-4571).
  const worker: Worker = isCodebasePass(row) ? { job: row.job, codebasePass: true } : row.job;
  const kubernetes = reportedHere(client.cellId);
  const learned = kubernetes ? await learnedSizeFor(worker, productId, productSlug, learnedPercentileOf(client.cellId)) : null;
  const node = kubernetes ? nodeLimitBytes(client.cellId, worker) : null;
  const sized = learned ? { ...learned.size, ...(node ? { memoryLimitBytes: node } : {}) } : sizeFor(worker, productSlug);
  // A session moved for memory (AFK-2624) asks what its move raised it to,
  // for the rest of its life, and starts cold: a warm pod is its job's size.
  const moved = await sessionMovedBytes(sessionId);
  // A change Verify's todo is on its round (AFK-4723), claimed before its launch.
  const verifyOf = row.job === "verify" ? ((await verificationOfSession(sessionId))?.todoId ?? null) : null;
  const { size, ...clamp } = askedOf(client.cellId, worker, wanted(sized, moved), ownRoom(sessionId, verifyOf));
  const todo = row.altitude === "todo" && row.job === "do" ? await getTodo(row.attachId) : null;
  const fresh = !!todo && row.cliSessionId === null && freshTodo(todo);
  const incident = !!todo && todo.incidentAt !== null;
  // A Do preempted before ranks above a fresh one in its cell (AFK-7449).
  const preempted = kubernetes && row.job === "do" ? await sessionPreemptions(sessionId) : 0;
  return {
    sessionId,
    cellId: client.cellId,
    cellName: cell?.name ?? "its cell",
    clientId,
    clientSlug: served?.slug ?? clientId,
    productId,
    productSlug,
    job: row.job,
    ...(typeof worker === "string" ? {} : { codebasePass: true as const }),
    ...(row.altitude === "todo" && row.job === "do" ? { todoId: row.attachId } : verifyOf ? { todoId: verifyOf } : {}),
    ...(moved ? { size, warm: null, moved: true } : { size, warm: warmFits(client.cellId, warmPoolFor(worker, productSlug), learned, size) }),
    ...(learned ? { learned: { lives: learned.lives, learned: learned.learned } } : {}),
    ...clamp,
    ...(fresh ? { fresh: true } : {}),
    ...(incident ? { incident: true } : {}),
    ...(preempted > 0 ? { preempted } : {}),
  };
}

/**
 * The warm pool a session may claim from (AFK-11778): its own, unless it
 * learned a size and asks more than the pool's pods, where it starts cold at
 * what it asks.
 */
function warmFits(cellId: string, pool: string | null, learned: Awaited<ReturnType<typeof learnedSizeFor>> | null, size: SessionSize): string | null {
  if (!pool || !learned) return pool;
  return size.memoryBytes > warmSizeIn(cellId, pool).memoryBytes ? null : pool;
}

/** What a session wants before any clamp: its size, or what a move raised it to (AFK-2624). */
function wanted(sized: SessionSize, moved: number | null): SessionSize {
  return moved ? { ...sized, memoryBytes: moved } : sized;
}

/** What holds no room beside a session: itself, and for a Verify on its round the ready sweep's promise of room to it (AFK-11092). */
function ownRoom(sessionId: string, verifyOf: string | null): string[] {
  return verifyOf ? [sessionId, `promise:verify:${verifyOf}`] : [sessionId];
}

/**
 * What a session asks (AFK-10860): what it wants, clamped at what it may ask
 * ({@link clampedSize}), and a Verify at the room beside the sessions it
 * can't preempt too ({@link roomBesideHeld}), its limit kept, and, where that
 * cut it, what it would have asked.
 */
function askedOf(cellId: string, w: Worker, wants: SessionSize, own: string[]): { size: SessionSize; clampedFrom?: number } {
  const clamped = clampedSize(cellId, w, wants);
  const beside = jobOf(w) === "verify" ? roomBesideHeld(cellId, own) : null;
  const size = beside !== null && beside < clamped.memoryBytes ? { ...clamped, memoryBytes: beside, memoryLimitBytes: Math.max(wants.memoryBytes, wants.memoryLimitBytes ?? 0) } : clamped;
  return size.memoryBytes < wants.memoryBytes ? { size, clampedFrom: wants.memoryBytes } : { size };
}

/**
 * What a Verify may ask of a one-node cell that keeps a reserve (AFK-11092):
 * what its node gives a pod ({@link sessionCap}) less what the sessions it
 * can't preempt hold there ({@link heldBeside}). Its class preempts only
 * Dos, so asked beside those it would wait Pending until they end. Null,
 * clamping nothing, on a cell that sizes a pool or keeps no reserve, or
 * where that leaves no room at all, where it asks as before and waits.
 */
function roomBesideHeld(cellId: string, own: string[]): number | null {
  const report = keptOneNode(cellId);
  const cap = report ? sessionCap(cellId, "verify") : null;
  if (!report || cap === null) return null;
  const room = Math.floor((cap - heldBeside(cellId, report, own)) / MiB) * MiB;
  return room > 0 ? room : null;
}

/**
 * A cell's report where its cluster reads exactly one node, it sizes no
 * node pool and it keeps a reserve ({@link doRoomKept}), as the local
 * sample's. On more nodes the sessions held spread across them, so the
 * room beside them on any one isn't their sum's: nothing is clamped there.
 */
function keptOneNode(cellId: string): CellSessionReport | null {
  const report = state.reports.get(cellId);
  if (!report || report.budget.pools) return null;
  if (state.clusters.get(cellId)?.nodes.length !== 1) return null;
  return doRoomKept(report) === null ? null : report;
}

/**
 * What the sessions a Verify can't preempt hold in its cell, each with its
 * pod's overhead: every one Running or on its way but the Dos, so an idle
 * role's pod among them, and the unclaimed warm pods. `own` holds none.
 */
function heldBeside(cellId: string, report: CellSessionReport, own: string[]): number {
  const overhead = report.budget.overheadBytes ?? 0;
  const counted = new Set<string>(own);
  const running = report.sandboxes.filter((x) => x.mode === "Running" && !counted.has(x.session));
  for (const x of running) counted.add(x.session);
  const starts = [...state.starting.values()].filter((p) => p.cellId === cellId && !counted.has(p.sessionId));
  const sessions = [...running.filter((x) => x.job !== "do").map((x) => x.memoryBytes), ...starts.filter((p) => p.job !== "do").map((p) => p.size.memoryBytes)];
  const warm = (report.warm ?? []).reduce((n, w) => n + w.total * (warmPoolSize(w.pool).memoryBytes + overhead), 0);
  return sessions.reduce((n, bytes) => n + bytes + overhead, warm);
}

/**
 * The most memory one session of this job can ask of a cell (AFK-2624): a
 * node of the pool it would run on, or, on a cell that reports no pools, its
 * budget, as {@link neverHeld} reads them. Where its cluster reported one
 * (AFK-2628), what the largest node its pool has now can give a pod, its live
 * allocatable less its DaemonSets' requests (AFK-6479) and the cluster's own
 * workloads' that run there (AFK-10742). Null where the cell hasn't reported.
 */
export function largestHeld(cellId: string, w: Worker): number | null {
  const report = state.reports.get(cellId);
  if (!report) return null;
  const { memoryBytes, overheadBytes = 0, pools } = report.budget;
  const live = roomNow(cellId, w, !pools);
  if (live !== null) return live.bytes - overheadBytes;
  if (!pools) return memoryBytes - overheadBytes;
  return poolNodeBytes(report, w) - overheadBytes;
}

/** The most one node of the pools a session of this job runs on holds, as the cell's chart sizes them (AFK-1292). */
function poolNodeBytes(report: CellSessionReport, w: Worker): number {
  const pools = report.budget.pools;
  if (!pools) return report.budget.memoryBytes;
  const nodes = poolsOf(w).map((p) => pools[p]);
  return Math.max(...nodes.map((p) => (p && p.mostNodes > 0 ? p.nodeBytes : 0)));
}

/**
 * What the largest node of the pools a session of this job runs on can give
 * its pod (AFK-6479), or, where `last` and none has a node now, what the
 * largest gave when the hub last saw one (AFK-6680). Null where neither.
 */
export function roomNow(cellId: string, w: Worker, last: boolean): { bytes: number; daemons: boolean; last: boolean } | null {
  const pools = poolsOf(w);
  const cluster = state.clusters.get(cellId);
  const live = liveRoom(cluster, pools);
  if (live) return { ...live, last: false };
  const kept = last ? lastRoom(cluster, pools) : null;
  return kept ? { ...kept, last: true } : null;
}

/**
 * The most a Kubernetes-placed cell's Dos may hold where its pool can't add
 * a node (AFK-10246), so the chart's `sessions.reserve` stays free beside
 * them for the conversations and landings that start there, which then take
 * it rather than evict a Do: its `sessions.memory` less the reserve where it
 * sizes no node pool, as the local sample's and staging's one node, and its
 * Dos' pool's nodes, each less the reserve, once that pool is at its
 * `pool.node.most`. Null where it keeps no reserve or its pool can still add
 * a node, where an evicted Do moves to a new one, so nothing changes there.
 */
export function doRoomKept(report: CellSessionReport): number | null {
  const { memoryBytes, reserveBytes, pools } = report.budget;
  if (!(reserveBytes > 0)) return null;
  if (!pools) return memoryBytes > 0 ? memoryBytes - reserveBytes : null;
  const burst = pools.burst;
  if (!(burst.mostNodes > 0 && burst.nodes.length >= burst.mostNodes)) return null;
  return burst.mostNodes * Math.max(0, burst.nodeBytes - reserveBytes);
}

/**
 * The most memory a session of this job may ask of a cell that places by
 * Kubernetes (AFK-10860): what the largest node of its pool can give its pod
 * ({@link largestHeld}), never past a node of its pool as the chart sizes it,
 * floored to whole MiB as a pod writes it, and for a
 * Do or a codebase pass, less the chart's `sessions.reserve` where its pool can't add a node
 * ({@link doRoomKept}), so the conversations and Verifies that start there
 * still fit beside it. Null on a cell that admits, where the cell hasn't
 * reported, or where its
 * nodes came without their DaemonSets read, so what a pod can get isn't
 * known (AFK-6479): nothing is clamped there. Its CPU's is
 * {@link sessionCpuCap}.
 */
export function sessionCap(cellId: string, w: Worker): number | null {
  const report = state.reports.get(cellId);
  const held = report ? largestHeld(cellId, w) : null;
  if (!report || held === null) return null;
  if (roomNow(cellId, w, !report.budget.pools)?.daemons === false) return null;
  return Math.floor((Math.min(held, chartHeld(report, w, held)) - keptBeside(report, w)) / MiB) * MiB;
}

/** The most a node of a session's pool holds as the chart sizes it, which the cell's packing reads (AFK-1292); `held` where the chart sizes no pool. */
function chartHeld(report: CellSessionReport, w: Worker, held: number): number {
  return report.budget.pools ? poolNodeBytes(report, w) - (report.budget.overheadBytes ?? 0) : held;
}

/**
 * What a session leaves free beside it: a Do or a codebase pass, which is
 * sized and admitted as one (AFK-11403), the reserve, where its pool can't
 * add a node ({@link doRoomKept}); a Verify, which the reserve is kept for,
 * and anything else, nothing.
 */
function keptBeside(report: CellSessionReport, w: Worker): number {
  return doesDoWork(w) && jobOf(w) !== "verify" && doRoomKept(report) !== null ? report.budget.reserveBytes : 0;
}

/**
 * The most CPU, in millicores, one session of this job may ask of a cell
 * that places by Kubernetes (AFK-13336): what the largest node of its pool
 * can give its pod now ({@link liveCpuRoom}), less a sandboxed pod's
 * RuntimeClass overhead. Null where its agent sent no node's CPU, as one
 * from before, where no node of its pool is up, or where that leaves
 * nothing: nothing is clamped there.
 */
export function sessionCpuCap(cellId: string, w: Worker): number | null {
  const report = state.reports.get(cellId);
  const room = report ? liveCpuRoom(state.clusters.get(cellId), poolsOf(w)) : null;
  if (!report || room === null) return null;
  const cap = room - (report.budget.overheadMillis ?? 0);
  return cap > 0 ? cap : null;
}

/**
 * A size as a session asks it of a cell that places by Kubernetes: its
 * memory request at most {@link sessionCap} (AFK-10860) and its CPU request
 * at most {@link sessionCpuCap} (AFK-13336), each limit what it was, so it
 * starts and can still use what its node has. Each is unchanged where it
 * fits, or where its cap is nothing, which {@link neverHeld} holds for
 * memory.
 */
export function clampedSize(cellId: string, w: Worker, size: SessionSize): SessionSize {
  const cap = sessionCap(cellId, w) ?? 0;
  const cpuCap = sessionCpuCap(cellId, w);
  const cpu = cpuCap !== null && size.cpuRequestMillis > cpuCap ? { ...size, cpuRequestMillis: cpuCap } : size;
  if (cap <= 0 || size.memoryBytes <= cap) return cpu;
  return { ...cpu, memoryBytes: cap, memoryLimitBytes: Math.max(size.memoryBytes, size.memoryLimitBytes ?? 0) };
}
