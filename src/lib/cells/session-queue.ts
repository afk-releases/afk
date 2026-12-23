import type { CellSessionReport, CheckPodRoom, SessionSize } from "./types";
import { type CellView, type CheckPodWait, type Placement, podWaitIn, poolAtMost, state, wakeWaiting } from "./session-state";
import { SESSION_SIZES, doRoomKept, largestHeld, warmPoolSize } from "./session-sizes";

export { doRoomKept };

/**
 * Sessions in cells: a cell's use and its queue of starts (AFK-5965, out of
 * `sessions.ts`): what runs and waits, the queue depth, the pacing of new
 * starts behind a cell's landings, the order Dos are handed over in, and
 * the client's pods left under its quota.
 */

/**
 * How much of a cell's memory its sessions hold: what it reported running,
 * and what is on its way there.
 */
export function cellUse(cellId: string, s: CellView = state): { memoryBytes: number; dos: number; sessions: number } {
  const report = s.reports.get(cellId);
  // A sandboxed cell's pods each cost their node more than their size (AFK-1135).
  const overhead = report?.budget.overheadBytes ?? 0;
  let memoryBytes = 0;
  let dos = 0;
  let sessions = 0;
  const counted = new Set<string>();
  for (const x of report?.sandboxes ?? []) {
    if (x.mode !== "Running") continue;
    counted.add(x.session);
    memoryBytes += x.memoryBytes + overhead;
    sessions++;
    if (x.job === "do") dos++;
  }
  for (const p of s.starting.values()) {
    if (p.cellId !== cellId || counted.has(p.sessionId)) continue;
    memoryBytes += p.size.memoryBytes + overhead;
    sessions++;
    if (p.job === "do") dos++;
  }
  return { memoryBytes, dos, sessions };
}

/**
 * What a Kubernetes-placed cell holds now (AFK-2627), as its pods say it:
 * `running`, sessions whose pod is on a node, or whose agent doesn't say;
 * `waiting`, those handed to the cell whose pod isn't yet, sent and not yet
 * reported, or reported with no node (Pending); `dos`, the Dos among the
 * waiting; and `full`, whether those Dos fill its queue, so the hub hands
 * it no other (see {@link queueFull}). Null where the cell hasn't reported.
 */
export function cellQueue(cellId: string, s: CellView = state): { running: number; waiting: number; dos: number; full: boolean } | null {
  const q = queueSessions(cellId, s);
  return q && { running: q.running, waiting: q.waiting.length, dos: q.dos, full: q.full };
}

/** The sessions `cellQueue` counts as waiting, by id (AFK-6586): the Cells card names their Dos apart from those running. Null where the cell hasn't reported. */
export function waitingSessionsIn(cellId: string, s: CellView = state): Set<string> | null {
  const q = queueSessions(cellId, s);
  return q && new Set(q.waiting);
}

function queueSessions(cellId: string, s: CellView): { running: number; waiting: string[]; dos: number; full: boolean } | null {
  const report = s.reports.get(cellId);
  if (!report) return null;
  const overhead = report.budget.overheadBytes ?? 0;
  let running = 0;
  const waiting: string[] = [];
  let dos = 0;
  let dosBytes = 0;
  // Whether a waiting Do's pod says no node is coming for it (AFK-8991): it waits for room.
  let unmade = false;
  const counted = new Set<string>();
  for (const x of report.sandboxes) {
    if (x.mode !== "Running") continue;
    counted.add(x.session);
    // Waiting only where the agent says so: an agent from before sends no
    // node at all, and absent is unknown, read as running (AFK-2627).
    if (x.node !== null && !x.waiting) running++;
    else {
      waiting.push(x.session);
      // A Do's pod no node there could take holds no place in the queue (AFK-7391); one waiting for the
      // node its pool makes holds its room in it, though its cell reads it nowhere (AFK-13020).
      const wait = podWaitIn(report, x);
      if (x.job === "do" && wait !== "nowhere") {
        dos++;
        dosBytes += x.memoryBytes + overhead;
        if (wait === "room") unmade = true;
      }
    }
  }
  for (const p of s.starting.values()) {
    if (p.cellId !== cellId || counted.has(p.sessionId)) continue;
    waiting.push(p.sessionId);
    if (p.job === "do") {
      dos++;
      dosBytes += p.size.memoryBytes + overhead;
    }
  }
  return { running, waiting, dos, full: queueFull(cellId, report, dos, dosBytes, unmade) };
}

/**
 * Whether the Dos waiting in a Kubernetes-placed cell for a node fill its
 * queue (AFK-2627, AFK-8991), so the hub hands it no other Do. The queue
 * keeps the Dos past it in afk's order and under afk's holds, and shows the
 * cell's pool only the work a node more would take, so the pool grows a
 * node at a time; a Do it holds waits in afk, and is handed over once one
 * there is placed. It is full once the waiting Dos ask, with each pod's
 * overhead, what one node of the Dos' pool gives a Do (`largestHeld`), where
 * that pool can add a node. A Do's pod waits for a node there too while
 * the pool has none and can add one, though its cell reads it as one no
 * node there could take (AFK-13020, {@link podWaitIn}). Where the pool
 * can't add a node, at its most nodes, or where a waiting Do's pod says no
 * node is coming for it, or where no node size is known, one waiting Do
 * fills it: no node more is coming for a second, which would only leave
 * afk's order. A cell's `sessions.queueDepth` overrides it, as a count of
 * Dos.
 */
function queueFull(cellId: string, report: CellSessionReport, dos: number, dosBytes: number, unmade: boolean): boolean {
  if (report.queueDepth !== undefined) return dos >= report.queueDepth;
  if (dos === 0) return false;
  const atMost = poolAtMost(report);
  const node = largestHeld(cellId, "do");
  if (atMost || unmade || node === null || node <= 0) return true;
  return dosBytes >= node;
}

/** The Dos waiting in afk to be handed to a Kubernetes-placed cell (AFK-2627), in the order they came: the cell's queue is full. */
export function queuedDos(cellId: string, s: CellView = state): Placement[] {
  return [...s.queued.values()].filter((q) => q.cellId === cellId && q.job === "do");
}

/**
 * The Dos waiting in afk for a Kubernetes-placed cell in the order it hands
 * them over (AFK-4037): every Do coming back first, then the new ones, each
 * in the order they came.
 */
export function handOverOrder(cellId: string, s: CellView = state): Placement[] {
  const queued = queuedDos(cellId, s);
  return [...queued.filter((q) => !q.fresh), ...queued.filter((q) => q.fresh)];
}

/**
 * How many of a Kubernetes-placed cell's sessions wait for room that a new
 * Do waits behind (AFK-4037): a pod Pending for room on the nodes there are,
 * never for a node its pool is making, unless it is a new Do's, which the
 * queue depth holds; a Do coming back that waits in afk's queue; and a
 * landing's check whose pod waits for room or the checks quota refused.
 * A pod no node there could take however much room freed (AFK-7391) waits
 * for no room, so it holds nothing back.
 */
export function waitsForRoomIn(cellId: string, s: CellView = state): number {
  const report = s.reports.get(cellId);
  if (!report) return 0;
  let n = 0;
  for (const x of report.sandboxes) if (x.mode === "Running" && podWaitIn(report, x) === "room" && (x.job !== "do" || s.backPods?.get(x.session) === cellId)) n++;
  for (const q of s.queued.values()) if (q.cellId === cellId && q.job === "do" && !q.fresh) n++;
  return n + checksWaitingIn(cellId, s);
}

/**
 * How many landings, and checks of none, wait for room in this cell
 * (AFK-4037): each landing once (AFK-7973), whether the lander holds it or
 * pods of its own wait in the cell, and each check of no landing's.
 */
export function checksWaitingIn(cellId: string, s: CellView = state): number {
  let n = 0;
  for (const c of s.checkWaits?.values() ?? []) if (c.cellId === cellId && !c.landing) n++;
  return n + landingsWaitingIn(cellId, s);
}

/** How many landings, of `only` where given, wait for room in this cell (AFK-7973), each once, whether the lander holds it or pods of its own wait there. */
function landingsWaitingIn(cellId: string, s: CellView = state, only?: ReadonlySet<string>): number {
  const landings = new Set<string>();
  for (const [id, c] of s.landingWaits?.() ?? []) if (c === cellId) landings.add(id);
  for (const c of s.checkWaits?.values() ?? []) if (c.cellId === cellId && c.landing) landings.add(c.landing);
  if (only) return [...landings].filter((id) => only.has(id)).length;
  return landings.size;
}

/**
 * The most new Dos a cell may owe at once while landings hold them back
 * (AFK-8178, AFK-8991): the start of the landing that landed last. A start
 * is owed for each landing that lands while the queue is full, and none is
 * banked for Dos not yet there to take it, so Dos that turn up after
 * landings landed with none ready start one at a time, as landings land,
 * not in a burst: two that land before a Do takes the first's start earn one.
 */
export const PACED_MOST = 1;

/**
 * Whether what waits for room in a Kubernetes-placed cell holds a new Do
 * back (AFK-4037): anything but a landing does; landings alone do only
 * while the cell owes no new Do for a landing that landed (AFK-8178,
 * AFK-9291) beyond the new Dos the ready sweep has promised room there and
 * not yet handed over (AFK-8991), so new Dos start as landings drain rather
 * than once none waits, and one owed start lets the sweep promise one.
 */
export function finishHolds(cellId: string, s: CellView = state): boolean {
  const all = waitsForRoomIn(cellId, s);
  if (all === 0) return false;
  const landings = landingsWaitingIn(cellId, s);
  if (all > landings) return true;
  return (s.paced?.get(cellId) ?? 0) - promisedNewIn(cellId, s) <= 0;
}

/** The new Dos the ready sweep has promised room in this cell and not yet handed over (AFK-8991): each spends an owed start from its promise. */
function promisedNewIn(cellId: string, s: CellView): number {
  let n = 0;
  for (const [key, p] of s.starting) if (p.cellId === cellId && p.job === "do" && p.fresh && key.startsWith("promise:")) n++;
  return n;
}

/**
 * A landing whose checks put pods on this cell's checks pool landed
 * (AFK-9291): where landings of its repo, `ofRepo` by id, still wait for
 * room there and nothing but landings does, the cell owes one more new Do,
 * up to {@link PACED_MOST}; where none waits, it owes none. A landing that
 * fails or meets a conflict asks again, so it drains no queue and earns
 * nothing, and neither does one of a repo none of whose landings wait there.
 */
export function landingLanded(cellId: string, ofRepo: ReadonlySet<string>): void {
  const landings = landingsWaitingIn(cellId);
  if (landings === 0) state.paced!.delete(cellId);
  else if (waitsForRoomIn(cellId) === landings && landingsWaitingIn(cellId, state, ofRepo) > 0) state.paced!.set(cellId, Math.min(PACED_MOST, (state.paced!.get(cellId) ?? 0) + 1));
  wakeWaiting();
}

/** How many new Dos a cell owes for landings that landed while landings alone held new Dos there (AFK-8178). */
export function pacedIn(cellId: string): number {
  return state.paced!.get(cellId) ?? 0;
}

/** A new Do handed over to a cell: it spends what the cell owes while landings wait there, and none is owed once none does (AFK-8178). */
export function pacedStart(cellId: string): void {
  const owed = state.paced!.get(cellId) ?? 0;
  if (landingsWaitingIn(cellId) === 0 || owed <= 1) state.paced!.delete(cellId);
  else state.paced!.set(cellId, owed - 1);
}

/**
 * Say whether a check pod waits for room in its cell (AFK-4037): Pending
 * for room, or refused by the checks quota, with its landing, null where it
 * has none. Called again with false once it is placed, asks again, or ends.
 */
export function checkWaitsForRoom(cellId: string, key: string, waiting: boolean, landing: string | null = null): void {
  if (waiting) state.checkWaits!.set(key, { cellId, landing });
  else if (state.checkWaits!.delete(key)) {
    unpaced();
    wakeWaiting();
  }
}

/**
 * Say where a check's or a recording's pod stands, as its cell said
 * (AFK-14833), or null once its run asks for a pod again or ends: it waits
 * for room while the last word was `room`, and has fallen back to the
 * cell's pool once a word was `cell`. {@link checkWaitsForRoom} counts a
 * refusal of the checks quota too, which no session's end makes room for;
 * idle sessions end only for these (`roomWaiter`).
 */
export function podSaidRoom(cellId: string, key: string, said: { job: CheckPodWait["job"]; room: CheckPodRoom } | null): void {
  if (!said) return void state.podWaits!.delete(key);
  const fellBack = state.podWaits!.get(key)?.fellBack === true || said.room === "cell";
  state.podWaits!.set(key, { cellId, job: said.job, fellBack, waiting: said.room === "room" });
}

/**
 * Where the landings waiting at the lander for room are read from
 * (AFK-7973): the lander, once loaded, says.
 */
export function landingWaitsFrom(read: () => ReadonlyMap<string, string>): void {
  state.landingWaits = read;
}

/** The lander's landings moved: a new Do held behind one looks again. */
export function landingsMoved(): void {
  unpaced();
  wakeWaiting();
}

/** Each cell where no landing waits for room any more owes no new Do (AFK-8178), however the last stopped waiting. */
function unpaced(): void {
  for (const cellId of [...state.paced!.keys()]) if (landingsWaitingIn(cellId) === 0) state.paced!.delete(cellId);
}

/**
 * How many of a Kubernetes-placed cell's sessions wait for room ahead of a
 * new Do (AFK-4037): the Dos waiting there or in afk's queue, as
 * `dosAheadIn` counts them, and everything else a new Do waits behind.
 * `self`, a new Do already in afk's queue, counts only the Dos queued
 * before it. Null where the cell hasn't reported.
 */
export function aheadOfNew(cellId: string, s: CellView = state, self?: string): number | null {
  const queue = cellQueue(cellId, s);
  if (!queue) return null;
  const order = handOverOrder(cellId, s);
  const at = self ? order.findIndex((q) => q.sessionId === self) : -1;
  // The Dos are counted above; these are the rest that wait for room.
  let others = checksWaitingIn(cellId, s);
  const report = s.reports.get(cellId)!;
  for (const x of report.sandboxes) if (x.mode === "Running" && podWaitIn(report, x) === "room" && x.job !== "do") others++;
  return queue.dos + (at >= 0 ? at : order.length) + others;
}

/** Whether another Do came to afk's queue in this cell before `p` did, and still waits there (AFK-4059). */
export function behindQueuedDo(p: Placement): boolean {
  const first = queuedDos(p.cellId)[0];
  return !!first && first.sessionId !== p.sessionId;
}

/**
 * How many Dos wait ahead of the next in a Kubernetes-placed cell (AFK-2627):
 * those waiting there for a node, and those afk holds because its queue is
 * full. Null where the cell hasn't reported.
 */
export function dosAheadIn(cellId: string, s: CellView = state): number | null {
  const queue = cellQueue(cellId, s);
  return queue ? queue.dos + queuedDos(cellId, s).length : null;
}

/**
 * The pods a Kubernetes-placed cell has left for a client's sessions
 * (AFK-7831): its namespace's pod limit, as the agent applies it, less the
 * pods its report says that quota counts, and less each session handed over
 * or promised there that the report doesn't yet hold running, since its pod
 * isn't yet counted. A claimed warm pod is counted already. Null where the
 * cell hasn't reported, or its agent reports no pods for the client.
 */
export function podsLeftIn(cellId: string, clientId: string, s: CellView = state): { left: number; limit: number } | null {
  const report = s.reports.get(cellId);
  const pods = report?.pods?.find((q) => q.clientId === clientId);
  if (!report || !pods) return null;
  const running = new Set(report.sandboxes.filter((x) => x.mode === "Running").map((x) => x.session));
  let coming = 0;
  for (const p of s.starting.values()) if (p.cellId === cellId && p.clientId === clientId && !running.has(p.sessionId) && !s.claiming.has(p.sessionId)) coming++;
  return { left: pods.limit - pods.used - coming, limit: pods.limit };
}

/**
 * The pods of a sessions namespace no new Do takes (AFK-7831), kept for
 * conversations, role wakes and Dos coming back: a fifth of its limit, 8 at
 * 40, which covered the role and conversation starts at the peak of 17 Nov
 * 2026, and at least 2, so a person's conversation and a role wake can both
 * start at once however low a cell sets its limit.
 */
export function podReserve(limit: number): number {
  return Math.max(2, Math.ceil(limit / 5));
}

/**
 * Whether a Do is held for its client's sessions pods (AFK-7831), so the
 * quota never refuses its pod: a new one while no more than the reserve is
 * left, any other, coming back, for its verdict or an incident's, once none
 * is. A conversation, a role wake or a Verify is held too once none is left,
 * and waits in afk for a pod (AFK-7832).
 */
export function podsHold(cellId: string, clientId: string, fresh: boolean, s: CellView = state): boolean {
  const pods = podsLeftIn(cellId, clientId, s);
  return !!pods && pods.left <= (fresh ? podReserve(pods.limit) : 0);
}

/**
 * Where a start stands for its client's sessions pods (AFK-7832), lowest
 * first, as the cell's priority classes rank its pod where a node is short:
 * a conversation a person waits on; a role's, a pass's or any other
 * conversation; a Do back for its verdict or an incident's (AFK-6072,
 * AFK-7391); a Verify; any other Do coming back; a new Do.
 */
export function podRank(p: Pick<Placement, "job" | "codebasePass" | "person" | "verdict" | "incident" | "fresh">): number {
  if (p.job === "verify") return 3;
  if (p.job !== "do") return p.person && !p.codebasePass ? 0 : 1;
  if (p.verdict || p.incident) return 2;
  return p.fresh ? 5 : 4;
}

/**
 * Whether a start waits in afk behind another for its client's sessions pods
 * (AFK-7832): one waiting there that {@link podRank} puts ahead of it, or,
 * down to a Verify, one of its own rank that came first. Dos coming back
 * keep `handOverOrder`'s order among themselves. False where its cell
 * reports no pods for the client.
 */
export function podsAhead(p: RoomAsk, s: CellView = state): boolean {
  if (!podsLeftIn(p.cellId, p.clientId, s)) return false;
  const rank = podRank(p);
  let before = true;
  for (const q of s.queued.values()) {
    if (q.sessionId === p.sessionId) {
      before = false;
      continue;
    }
    if (q.cellId !== p.cellId || q.clientId !== p.clientId) continue;
    const r = podRank(q);
    if (r < rank || (r === rank && before && rank <= 3)) return true;
  }
  return false;
}

/** What a start asks of a Kubernetes-placed cell's room (AFK-5965): a placement, or the ready sweep's question for a todo not yet started, whose `sessionId` is none in the queue. A Do's `size` is what its pod will ask, the default Do's where absent. */
export type RoomAsk = Pick<Placement, "sessionId" | "cellId" | "clientId" | "job" | "fresh" | "verdict" | "incident" | "person" | "codebasePass"> & { size?: Pick<SessionSize, "memoryBytes"> };

/**
 * Whether a Do would take the reserve its cell keeps where its pool can't
 * add a node (AFK-10246, {@link doRoomKept}): the sessions on the Dos' pool,
 * running or waiting, handed over or promised, and its unclaimed warm pods,
 * which are a person's conversations made ahead, with it, each with its pod's
 * overhead, would hold more than the cell gives Dos ({@link sessionsHeldIn}).
 * Every session on the Dos' pool counts, not only the Dos (AFK-10764): a
 * role's, an exploration's or a Verify's pod running there holds its room as
 * a Do's does, so the reserve stays free beside all of them. Where the cell
 * reports a steady pool, a session placed there and the warm pods made there
 * take none of the Dos' room and are left out; a cell that sizes no pool
 * counts every session. A suspended session holds none. Never while no Do is
 * there, so a Do always starts in a cell however small.
 */
function takesKeptRoom(p: RoomAsk, s: CellView): boolean {
  const report = s.reports.get(p.cellId);
  const most = report ? doRoomKept(report) : null;
  if (!report || most === null) return false;
  const overhead = report.budget.overheadBytes ?? 0;
  const { bytes, dos } = sessionsHeldIn(report, p, s);
  if (dos === 0) return false;
  return bytes + (p.size?.memoryBytes ?? SESSION_SIZES.do.memoryBytes) + overhead > most;
}

/**
 * What the sessions in `p`'s cell hold for {@link takesKeptRoom}, each with
 * its pod's overhead: every running one (a pod no node there could take
 * aside, AFK-7391), its unclaimed warm pods, and every start handed over or
 * promised there that its report doesn't yet hold, `p` itself aside; and how
 * many of them are Dos. Where the cell has a steady pool, what is on it
 * (a session placed there, and the warm pods, which are made there) takes
 * none of the Dos' pool's room, so it is left out.
 */
function sessionsHeldIn(report: CellSessionReport, p: RoomAsk, s: CellView): { bytes: number; dos: number } {
  const overhead = report.budget.overheadBytes ?? 0;
  const steady = report.budget.pools?.steady !== undefined;
  const onDosPool = (x: { pool?: "burst" | "steady" }) => !steady || x.pool !== "steady";
  const running = report.sandboxes.filter((x) => x.mode === "Running");
  const counted = new Set(running.map((x) => x.session));
  const placed = running.filter((x) => !x.nowhere).filter(onDosPool);
  // A start the report doesn't yet hold, other than the one asking.
  const starts = [...s.starting.values()]
    .filter((q) => q.cellId === p.cellId)
    .filter((q) => !counted.has(q.sessionId))
    .filter((q) => q.sessionId !== p.sessionId)
    .filter(onDosPool);
  const warm = (steady ? [] : (report.warm ?? [])).reduce((n, w) => n + w.total * (warmPoolSize(w.pool).memoryBytes + overhead), 0);
  const held = [...placed.map((x) => ({ job: x.job, bytes: x.memoryBytes })), ...starts.map((q) => ({ job: q.job, bytes: q.size.memoryBytes }))];
  return { bytes: warm + held.reduce((n, h) => n + h.bytes + overhead, 0), dos: held.filter((h) => h.job === "do").length };
}

/**
 * Whether a Kubernetes-placed cell takes a start now, or why it waits in afk
 * (AFK-5965): the one rule the ready sweep's promise of room (`roomIn`) and
 * the hand-over (`admitting`) both read, so the sweep promises a start only
 * where the hand-over would take it. Null where it is handed over. `pods`
 * where its client's sessions pods hold it (AFK-7831, AFK-7832): a new Do
 * short of the reserve, any other start once none is left, or a start ranked
 * ahead of it waiting for one. A conversation, a Verify among them, and a Do
 * back for its verdict or an incident's (AFK-6072, AFK-7391) wait for
 * nothing else. Any other Do: `room` while the Dos waiting there for a node
 * fill its queue (AFK-2627, `queueFull`); `queue` while a Do the hand-over order
 * puts ahead of it waits in afk, the start placed where the order would put
 * it, a Do coming back behind the Dos coming back and ahead of the new ones
 * (AFK-4037); `kept` while it would take the reserve a cell whose pool can't
 * add a node keeps for conversations and landings (AFK-10246,
 * {@link doRoomKept}); `finish` for a new Do while the cell's other waits
 * hold it.
 */
export function startRoom(p: RoomAsk, s: CellView = state): "pods" | "room" | "queue" | "kept" | "finish" | null {
  const back = p.verdict === true || p.incident === true;
  if (podsHold(p.cellId, p.clientId, p.job === "do" && p.fresh === true && !back, s) || podsAhead(p, s)) return "pods";
  if (p.job !== "do" || back) return null;
  const queue = cellQueue(p.cellId, s);
  if (!queue) return null;
  if (queue.full) return "room";
  const order = handOverOrder(p.cellId, s);
  const at = order.findIndex((q) => q.sessionId === p.sessionId);
  if (at > 0 || (at < 0 && order.some((q) => p.fresh === true || !q.fresh))) return "queue";
  if (takesKeptRoom(p, s)) return "kept";
  return p.fresh === true && finishHolds(p.cellId, s) ? "finish" : null;
}

/** For the Cells card: sessions running in a cell now. */
export function sessionsRunningIn(cellId: string): number {
  return cellUse(cellId).sessions;
}
