import type { SessionJob } from "../domain/jobs";
import { startPodWaits } from "./start-watch";
import { noteCellSandbox } from "./sandbox";
import type { CellCluster, CellPodEnd, CellPoolsReport, CellSessionReport, SessionSize } from "./types";
import { log } from "../log";

/**
 * Sessions in cells: the state every part reads (AFK-5965, out of
 * `sessions.ts`), kept on `globalThis` under the key it always had
 * (`__afkCellSessions`), so two copies of this module read one state
 * (Verification standard 2.15). What each cell said at its last poll and the
 * agents' reports, what is starting or booting, warm pods held unbound, a
 * placement's shape, and the reads of a cell's last report.
 */

/**
 * What a session is sized and admitted as: its job, and whether it is a
 * codebase pass (AFK-4571, `isCodebasePass`), which a placement carries. A
 * bare job is any session of that job but a pass.
 */
export type Worker = SessionJob | { job: SessionJob; codebasePass?: boolean };

export const jobOf = (w: Worker): SessionJob => (typeof w === "string" ? w : w.job);

// ---------------------------------------------------------------------------
// Where a session runs.

export interface Placement {
  sessionId: string;
  cellId: string;
  cellName: string;
  clientId: string;
  clientSlug: string;
  productId: string | null;
  productSlug: string | null;
  job: SessionJob;
  /** A codebase pass (AFK-4571), sized and admitted as a Do: see {@link doesDoWork}. */
  codebasePass?: true;
  size: SessionSize;
  /** The warm pool it may claim from (AFK-966); null for a Do. */
  warm: string | null;
  /** Whether a person waits on its start (AFK-4344): first for its client's sessions pods (AFK-7832). */
  person?: true;
  /** The client pool it was admitted to, where its cell reports pools (AFK-1292). */
  pool?: "burst" | "steady";
  /** Under its cell's Kubernetes placement (AFK-2625), how its size was read: from how many recent lives, and whether it is the reading's. */
  learned?: { lives: number; learned: boolean };
  /** Whether it asks what a move raised it to (AFK-2624), not its job's size. */
  moved?: boolean;
  /** What it would have asked where its request was clamped at what its cell can give (AFK-10860): learned, its job's default or raised by a move. */
  clampedFrom?: number;
  /** A Do's todo, or a change Verify's (AFK-4723), whose room the ready sweep promised it (AFK-4059): its admit takes the promise over. */
  todoId?: string;
  /**
   * A Do's promise that is the room its change Verify's round held, handed
   * to it at the verdict (AFK-6071): its own room question reads it as its
   * own, and its admit waits behind no Do in afk's queue. Under its cell's
   * Kubernetes placement the sweep's promise to a Do revived for its verdict
   * is one too (AFK-6072), and its admit hands it over at once, outside the
   * queue depth, its pod naming the verdict class.
   */
  verdict?: boolean;
  /**
   * How often a Do's session has been preempted (AFK-7449), read only under
   * its cell's Kubernetes placement: its pod names the do-back tier that
   * count gives, so the next preemption falls on a Do preempted fewer times.
   */
  preempted?: number;
  /**
   * A new Do, its todo no incident (AFK-4037): its session has never run,
   * nor failed to start. Under its cell's Kubernetes placement it is handed
   * over only while nothing else in the cell waits for room, and after
   * every Do coming back.
   */
  fresh?: boolean;
  /**
   * A Do on an open incident (AFK-7391), new or coming back: under its
   * cell's Kubernetes placement it is handed over at once, outside the queue
   * depth and ahead of afk's queue, its pod in the verdict class, as a Do
   * back for its verdict is (AFK-6072), so the work its incident holds stuck
   * never holds its fix off.
   */
  incident?: boolean;
  /**
   * Whether its pod has been asked of its cell (AFK-4197). Until then a
   * Sandbox of its session in the cell's report is the earlier pod's, a
   * revive's, which stays running rather than have the session's tokens
   * revoked under the new one.
   */
  asked?: boolean;
}

// Whether a Do on a todo starting now is new work (AFK-4037): decided in domain/todos.ts, where the ready sweep reads it too (AFK-8991).
export { freshTodo } from "../domain/todos";

// ---------------------------------------------------------------------------
// What each cell said at its last poll, and what is starting in it.

/** What a booting session hears at each report of its cell (AFK-5797): what its pod waits for, and its Sandbox as listed there, absent where it isn't (AFK-13385). */
export type PodWaitTell = (waiting: "node" | "room" | null, now: number, sandbox?: CellSessionReport["sandboxes"][number]) => void;

/** A check's or a recording's pod in a cell (AFK-14833): see `podWaits`. */
export interface CheckPodWait {
  cellId: string;
  job: "check" | "record";
  fellBack: boolean;
  /** Pending for room there, as its cell last said. */
  waiting: boolean;
}

interface State {
  /** Each cell's last report of its sessions (AFK-639): its budget and its Sandboxes. */
  reports: Map<string, CellSessionReport & { at: number }>;
  /** Sessions sent to a cell and not yet in its report, so admission counts them. */
  starting: Map<string, Placement>;
  /** Woken whenever room may have freed in a cell. */
  waiting: Set<() => void>;
  /** Sessions waiting for room, so the warm pools give way to them (AFK-966). */
  queued: Map<string, Placement>;
  /** Warm pods claimed and not yet in their cell's report as the session's (AFK-966). */
  claiming: Map<string, Placement>;
  /**
   * Sessions sent to a cell whose runner hasn't said hello yet, each until
   * when (AFK-1034). A cold pod takes a while to pull its images and attach
   * its disk, and its Sandbox is in the cell's report, so out of `starting`,
   * well before its runner is live: it is kept running all that time.
   */
  booting: Map<string, number>;
  /**
   * The landings' checks waiting for room in each cell, by run and pod
   * (AFK-4037): Pending for room their pool can't make, or refused by the
   * checks quota, each with its landing, null for a check of none. Under
   * Kubernetes placement a new Do waits behind them.
   */
  checkWaits?: Map<string, { cellId: string; landing: string | null }>;
  /**
   * The lander's check pods and journey recordings' pods a cell has said
   * where they stand, by run and pod (AFK-14833), each with its cell, its
   * kind, whether it has fallen back to the cell's own pool from a checks
   * pool, and whether it is Pending for room on the nodes there. Unlike
   * {@link checkWaits}, never one the checks quota refused, which no
   * session's end makes room for: afk ends idle sessions for those waiting
   * (`roomWaiter` in `room-ends.ts`).
   */
  podWaits?: Map<string, CheckPodWait>;
  /**
   * What reads the landings waiting at the lander for room, each with the
   * cell its checks run in (AFK-7973): the lander says, by
   * {@link landingWaitsFrom}. A new Do there waits behind them too.
   */
  landingWaits?: () => ReadonlyMap<string, string>;
  /**
   * The new Dos each Kubernetes-placed cell may start while only landings
   * waiting for room hold them back there (AFK-8178): one for each landing
   * that landed meanwhile while its repo's landings waited there (AFK-9291), at most {@link PACED_MOST}, spent by
   * each new Do handed over, and gone once no landing waits there.
   */
  paced?: Map<string, number>;
  /**
   * Dos coming back, or an incident's, handed to a Kubernetes-placed cell,
   * by session, with the cell (AFK-4037): a new Do waits behind their pods
   * while they wait for room. Any other Do's pod waits in the queue depth.
   */
  backPods?: Map<string, string>;
  /**
   * Booting sessions told when their cell says their pod waits (AFK-1292):
   * for a node its pool or the autoscaler is making, or, under Kubernetes
   * placement (AFK-2627), for room on the nodes there are. Each start in a
   * cell hears every report of that cell, `null` where its pod waits for
   * nothing or isn't in it (AFK-5797), and its Sandbox as listed there,
   * absent where it isn't (AFK-13385).
   */
  nodeWaits: Map<string, { cellId: string; tell: PodWaitTell }>;
  /**
   * Booting sessions told when their cell says a pod of their start ended
   * before its runner said hello (AFK-9367), with their cell and when it
   * last answered their start's ask: an end before that is the earlier pod's.
   */
  bootLosses?: Map<string, { cellId: string; answeredAt: () => number | null; told: (end: CellPodEnd) => void }>;
  /**
   * Booting sessions told when their cell says their pod was refused, and
   * when (AFK-4374), its disk refused (AFK-5153), or its pod stuck
   * `POD_STUCK_MS` on an image that won't pull or a crash loop (AFK-9570):
   * their start fails then.
   */
  refusals?: Map<string, (why: string, at: number | null, of: "pod" | "disk" | "stuck") => void>;
  /** What each cell's cluster can do, as its agent last said (AFK-2628). */
  clusters: Map<string, CellCluster>;
  /** What each session was last asked to grow to where it is (AFK-2628), so it isn't asked again until it grows a further step. */
  grown: Map<string, { cellId: string; bytes: number }>;
  /**
   * Warm pools, by cell, client and pool, whose last claim bound nothing,
   * each until when it takes no warm start (AFK-3956): its ready pod may be
   * one the controller won't hand over, and each start would wait a minute
   * for it. A claim on it that binds lifts it.
   */
  unbound: Map<string, number>;
  /** Each cell's last count of the sessions people started in each warm pool, and when it was read (AFK-4344). */
  warmUses?: Map<string, { at: number; uses: Map<string, number> }>;
  /**
   * When the hub first ruled each Sandbox suspended in its latest suspension
   * (AFK-5153), which its keep is counted from, and, once its keep has run
   * out, whether the hub held its transcript when last looked. Forgotten when
   * it runs again, and by a restarted hub, which only keeps a disk longer.
   */
  suspended?: Map<string, { since: number; saved?: { at: number; yes: boolean } }>;
  /** Sessions whose latest start failed, and whether their disk was refused (AFK-5153): their keep is over at once. */
  failed?: Map<string, { at: number; startedAt: number; disk: boolean }>;
  /** The cells whose last report was past the Sandboxes the hub reads (AFK-4375), so it is said once, until one falls back under. */
  pastCap?: Set<string>;
}

/**
 * What a cell holds, as admission counts it: the state now, or as the ready
 * sweep took it at its tick's start (AFK-4939), with what holds a new Do
 * behind a cell's landings and its Dos coming back (AFK-5965).
 */
export type CellView = Pick<State, "reports" | "starting" | "queued" | "claiming" | "paced" | "checkWaits" | "podWaits" | "backPods" | "landingWaits">;

export const g = globalThis as unknown as { __afkCellSessions?: State };

export const state: State = (g.__afkCellSessions ??= { reports: new Map(), starting: new Map(), waiting: new Set(), queued: new Map(), claiming: new Map(), booting: new Map(), nodeWaits: new Map(), clusters: new Map(), grown: new Map(), unbound: new Map(), warmUses: new Map() });

state.queued ??= new Map();

state.claiming ??= new Map();

state.booting ??= new Map();

state.nodeWaits ??= new Map();

state.refusals ??= new Map();

state.bootLosses ??= new Map();

state.clusters ??= new Map();

state.grown ??= new Map();

state.unbound ??= new Map();

state.suspended ??= new Map();

state.failed ??= new Map();

state.checkWaits ??= new Map();

state.podWaits ??= new Map();

state.backPods ??= new Map();

state.paced ??= new Map();

state.pastCap ??= new Set();

/**
 * How long a booting session's pod may wait on an image that won't pull, or
 * crash in a loop, before its start fails naming why (AFK-9570), rather than
 * at its hello's twenty minutes: a kubelet's pull backoff outlasts a registry's
 * blip by then, and a runner that crashes on start crashes again.
 */
export const POD_STUCK_MS = 2 * 60_000;

/** How long a pod has been stuck, from the cell's `since`; 0 where it says none. */
function stuckFor(since: string | null, now: number): number {
  const at = since ? Date.parse(since) : NaN;
  return Number.isFinite(at) ? now - at : 0;
}

/** A stuck pod's line: its container, the kubelet's reason and message. */
export function stuckLine(stuck: { container: string; reason: string; message: string }): string {
  return `${stuck.container}: ${stuck.reason}${stuck.message ? `: ${stuck.message}` : ""}`;
}

/** Whether a session's pod is still booting: sent to its cell, its runner not yet heard (AFK-1034). */
export function booting(sessionId: string, now = Date.now()): boolean {
  const until = state.booting.get(sessionId);
  if (until === undefined) return false;
  if (until > now) return true;
  state.booting.delete(sessionId);
  return false;
}

export function wakeWaiting() {
  for (const w of [...state.waiting]) w();
}

/**
 * Whether a cell's pool is at its most nodes (AFK-8991), so no node more is
 * coming for a pod waiting there: its Dos' pool, `burst`, unless another is
 * named, as a role's pod on the `steady` pool names it (AFK-14628).
 */
export function poolAtMost(report: CellSessionReport, pool: "burst" | "steady" = "burst"): boolean {
  const p = report.budget.pools?.[pool];
  return !!p && p.mostNodes > 0 && p.nodes.length >= p.mostNodes;
}

/**
 * What a session's pod Pending in its cell waits for, as the hub reads it,
 * null where it waits for nothing: a node its pool is making, room on the
 * nodes there are, or `nowhere`, no node there could take it (AFK-7391).
 * The cell's agent marks a pod nowhere where every node turned it away for
 * a selector or a lasting taint, which is every node while the Dos' pool
 * has none, all of them another pool's: so a Do's or a Verify's pod on that
 * pool, while it has no node and can add one, waits for the node its pool
 * makes (AFK-13020). The Do queue, what a new Do waits behind and the cell's
 * start watch all read it here.
 */
export function podWaitIn(report: CellSessionReport, x: CellSessionReport["sandboxes"][number]): "node" | "room" | "nowhere" | null {
  if (!x.waiting) return null;
  if (!x.nowhere) return x.waiting;
  return poolMakesFirstNode(report) && onDosPool(x) ? "node" : "nowhere";
}

/** Whether a cell's Dos' pool has no node yet, and room for one. */
function poolMakesFirstNode(report: CellSessionReport): boolean {
  const burst = report.budget.pools?.burst;
  return !!burst && burst.nodes.length === 0 && burst.mostNodes > 0;
}

/** Whether a session's pod is a Do's or a Verify's, on the Dos' pool. */
function onDosPool(x: CellSessionReport["sandboxes"][number]): boolean {
  return (x.job === "do" || x.job === "verify") && x.pool !== "steady";
}

/** What a booting session hears its pod waits for: a pod no node there could take, room, as before AFK-7391. */
function heardWait(wait: "node" | "room" | "nowhere" | null): "node" | "room" | null {
  return wait === "nowhere" ? "room" : wait;
}

/** A cell's report of its sessions, at each poll: its budget and what it runs, for admission. */
export function reportSessions(cellId: string, report: CellSessionReport): void {
  state.reports.set(cellId, { ...report, at: Date.now() });
  pastCap(cellId, report);
  noteCellSandbox(cellId, report.sandbox ?? null);
  for (const s of report.sandboxes) {
    // Only once its pod is asked for (AFK-4197): before, it is the earlier pod's.
    const starting = state.starting.get(s.session);
    if (starting?.cellId === cellId && starting.asked) state.starting.delete(s.session);
    const claimed = state.claiming.get(s.session);
    if (claimed?.cellId === cellId) {
      state.claiming.delete(s.session);
      state.unbound.delete(warmKey(claimed));
    }
    if (s.refused) state.refusals!.get(s.session)?.(s.refused, s.refusedAt ?? null, s.refusedDisk === true ? "disk" : "pod");
    else if (s.stuck && stuckFor(s.stuck.since, Date.now()) >= POD_STUCK_MS) state.refusals!.get(s.session)?.(stuckLine(s.stuck), null, "stuck");
  }
  // Each start in this cell hears what its pod waits for at this report, and only this cell's report (AFK-5797).
  const now = Date.now();
  tellStarts(cellId, report, now);
  // A Do's pod no longer in its cell, nor on its way, is forgotten (AFK-4037).
  const there = new Set(report.sandboxes.map((s) => s.session));
  for (const [id, cell] of state.backPods!) if (cell === cellId && !there.has(id) && !state.starting.has(id)) state.backPods!.delete(id);
  // Each start's room waits, which its cell-start watch leaves out of overdue (AFK-4410), and a pod no node there could take (AFK-7447).
  startPodWaits(cellId, new Map(report.sandboxes.flatMap((s) => {
    const wait = podWaitIn(report, s);
    return wait ? [[s.session, wait] as const] : [];
  })));
  wakeWaiting();
}

/** Each start booting in a cell hears what its pod waits for at its report, and its Sandbox as listed there (AFK-5797, AFK-13385). */
function tellStarts(cellId: string, report: CellSessionReport, now: number): void {
  const listed = new Map(report.sandboxes.map((s) => [s.session, s] as const));
  for (const [id, w] of state.nodeWaits) {
    const s = listed.get(id);
    if (w.cellId === cellId) w.tell(s ? heardWait(podWaitIn(report, s)) : null, now, s);
  }
}

/** Said once per cell while its reports run past the Sandboxes the hub reads (AFK-4375), and again once it falls back under. */
function pastCap(cellId: string, report: CellSessionReport): void {
  if (report.pastCap !== undefined) {
    if (!state.pastCap!.has(cellId)) log.warn("cells", `${cellId} reported ${report.pastCap} Sandboxes, past the ${report.sandboxes.length} the hub reads: the rest get no verdict until it holds fewer`);
    state.pastCap!.add(cellId);
  } else if (state.pastCap!.delete(cellId)) log.info("cells", `${cellId} reports ${report.sandboxes.length} Sandboxes, back under the most the hub reads: each gets a verdict`);
}

/** How long a warm pool whose claim bound nothing takes no warm start (AFK-3956). */
export const UNBOUND_HOLD_MS = 10 * 60_000;

function warmKey(p: Pick<Placement, "cellId" | "clientId" | "warm">): string {
  return `${p.cellId}/${p.clientId}/${p.warm}`;
}

/** A claim on this session's warm pool that bound nothing: no longer in flight, and the pool takes no warm start for a while (AFK-3956). */
export function unbound(p: Placement, now = Date.now()): void {
  state.claiming.delete(p.sessionId);
  if (p.warm) state.unbound.set(warmKey(p), now + UNBOUND_HOLD_MS);
}

/** Whether this session's warm pool takes no warm start now, after a claim on it that bound nothing (AFK-3956). */
export function warmHeld(p: Pick<Placement, "cellId" | "clientId" | "warm">, now = Date.now()): boolean {
  const until = state.unbound.get(warmKey(p));
  if (until === undefined) return false;
  if (until > now) return true;
  state.unbound.delete(warmKey(p));
  return false;
}

/** A ready warm pod for this session, where its client's pool has one no other start has claimed. */
export function warmReady(p: Placement): boolean {
  if (!p.warm || warmHeld(p)) return false;
  const pool = state.reports.get(p.cellId)?.warm?.find((w) => w.clientId === p.clientId && w.pool === p.warm);
  if (!pool) return false;
  let claimed = 0;
  for (const c of state.claiming.values()) if (c.cellId === p.cellId && c.clientId === p.clientId && c.warm === p.warm) claimed++;
  return pool.ready > claimed;
}

// ---------------------------------------------------------------------------
// Booting.

/** Keep a pod running while it boots, until when (AFK-1034): a research pod's too (AFK-1007). */
export function noteBooting(id: string, until: number): void {
  state.booting.set(id, until);
}

/** A pod that answered: its boot window is over, so its verdict reads what keeps it now. */
export function booted(id: string): void {
  state.booting.delete(id);
}

/**
 * Have a booting session hear its own cell say a pod of its start ended
 * (AFK-9367), until its hello or its failure. `answeredAt` is when its cell
 * last answered its start's ask, null before it has. The returned function
 * stops listening.
 */
export function onBootLoss(sessionId: string, cellId: string, answeredAt: () => number | null, told: (end: CellPodEnd) => void): () => void {
  const listener = { cellId, answeredAt, told };
  state.bootLosses!.set(sessionId, listener);
  return () => {
    if (state.bootLosses!.get(sessionId) === listener) state.bootLosses!.delete(sessionId);
  };
}

/**
 * The ends of a pod its start asked for that a booting session hears
 * (AFK-9367): what took the pod from outside. A deletion (a suspend, a drain
 * through the Eviction API, a person's delete) and the hub's own `pressure`
 * stay on the hello's wait.
 */
const BOOT_LOSSES: ReadonlySet<CellPodEnd["reason"]> = new Set(["preempted", "evicted", "node_lost", "oom_killed"]);

/**
 * Tell a booting session its cell says a pod of its start ended (AFK-9367),
 * where that is what it was: one of {@link BOOT_LOSSES}, from its own cell,
 * no earlier than the cell's answer to the start's latest ask. A revive's
 * start suspends the session's earlier pod before its cell answers, so that
 * pod's end tells nothing. An end's `at` is the control plane's time in
 * whole seconds, so the answer's is floored to its second to meet it; unlike
 * session-dispatch's REFUSAL_SKEW_MS, which widens a refusal's window for a cell's clock, this
 * allows no skew, so an end a slow cell clock puts before the answer stays
 * on the hello's wait. Whether it told.
 */
export function bootLost(cellId: string, end: CellPodEnd): boolean {
  const listener = state.bootLosses!.get(end.session);
  if (!listener || listener.cellId !== cellId || !BOOT_LOSSES.has(end.reason)) return false;
  const answeredAt = listener.answeredAt();
  if (answeredAt === null || Date.parse(end.at) < Math.floor(answeredAt / 1000) * 1000) return false;
  listener.told(end);
  return true;
}

/** What a cell's cluster can do, as its agent's hello said (AFK-2628): the hub's hello and poll keep it here. */
export function noteCellCluster(cellId: string, cluster: CellCluster | null | undefined): void {
  if (cluster) state.clusters.set(cellId, cluster);
}

/**
 * Whether a cell has reported to this process since it started, which is
 * when its nodes and pools are known (AFK-11053). Every cell places its
 * sessions by Kubernetes since afk's own admission went (AFK-2631).
 */
export function reportedHere(cellId: string): boolean {
  return state.reports.has(cellId);
}

/** The percentile of recent use a session in this cell asks, as its last report named it (AFK-13695); undefined reads p95. */
export function learnedPercentileOf(cellId: string): number | undefined {
  return state.reports.get(cellId)?.learnedPercentile;
}

/**
 * How long after this server starts a running Sandbox is left running though
 * no runner has been heard from it: its runner says hello every two seconds,
 * and is adopted at the first (AFK-659). Suspending it before then would kill
 * a turn a restart only paused.
 */
export const ADOPT_GRACE_MS = 2 * 60_000;

export const startedAt = Date.now();

/** The cells whose agent reported a gateway within the last `withinMs`: the ones the kill switch must reach (AFK-1062). */
export function gatewayCells(withinMs = 60_000, now = Date.now()): string[] {
  return [...state.reports.entries()].filter(([, r]) => r.gateway && now - r.at < withinMs).map(([id]) => id);
}

/** How many Sandboxes a cell's agent last reported Running: null where this process holds no report from it (AFK-2339). */
export function sandboxesRunningIn(cellId: string): number | null {
  const report = state.reports.get(cellId);
  return report ? report.sandboxes.filter((x) => x.mode === "Running").length : null;
}

/** Every session a cell's agent last reported a Sandbox for: whose gateway tokens the kill switch revokes (AFK-1062). */
export function reportedSandboxSessions(): string[] {
  return [...new Set([...state.reports.values()].flatMap((r) => (r.sandboxes ?? []).map((s) => s.session)))];
}

/** Where a cell's sessions reach its egress gateway (AFK-1000), as its agent last reported; null where it runs none. */
export function cellGateway(cellId: string): { host: string } | null {
  return state.reports.get(cellId)?.gateway ?? null;
}

/** The RuntimeClass a cell's eval pool runs under (AFK-4320), as its agent last reported: null where it names none, so it runs no eval. */
export function cellEvals(cellId: string): string | null {
  return state.reports.get(cellId)?.evals ?? null;
}

/** Whether a cell runs sessions, as its agent last reported: where its products' toolchains are built (AFK-1070). */
export function cellRunsSessions(cellId: string): boolean {
  return state.reports.has(cellId);
}

/** For the Cells card: a cell's client pools as its agent last reported them (AFK-1292); null where it reports none. */
export function cellPoolsOf(cellId: string): CellPoolsReport | null {
  return state.reports.get(cellId)?.budget.pools ?? null;
}

/** For the Cells card: what a cell's installed fence doesn't yet allow, as its agent last said (AFK-1070). */
export function cellFenceShort(cellId: string): string[] {
  return (state.reports.get(cellId)?.fence ?? []).filter((x) => typeof x === "string").slice(0, 8);
}
