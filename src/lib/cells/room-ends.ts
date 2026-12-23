import type { LiveSessionFace } from "../live-session-face";
import { liveSessions } from "../live-sessions";
import { log } from "../log";
import { ADOPTED_VIEWERS_BACK_MS } from "../rest-holds";
import { getCell } from "../store/bound/cells";
import { getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { type CellView, type CheckPodWait, poolAtMost, state } from "./session-state";
import { doRoomKept, queuedDos, startRoom } from "./session-queue";
import type { CellSessionReport } from "./types";

/**
 * Idle role sessions end where a session waits for room (AFK-11533,
 * AFK-14628). On a cell whose pool can't add a node ({@link doRoomKept}),
 * an idle role's or exploration's session keeps its pod for up to an hour
 * after it rests (the idle hold), or ten minutes after a `finished` rest
 * (the finish hold), so a follow-up finds it warm. There that pod is room
 * another session needs, and no node more is coming for it: on the local
 * sample a Do waited four hours behind about 3 GiB of idle role pods, and
 * a role wake's pod waited days behind idle explorations' while every new
 * Do waited behind it (`finishHolds`), and every landing's check pod waited
 * behind idle explorations at client altitude (AFK-14833). So while a Do, a
 * Verify, any other session, or a landing's check pod or a journey
 * recording's waits for room there ({@link roomWaiter}), afk ends that cell's
 * idle role sessions, oldest rest first, as the idle hold would have in time
 * (`endsForRoom` in `rest-holds.ts` says which, and spares the same ones).
 *
 * **One at a time.** afk's sums of a node's room can differ from the
 * scheduler's, so it ends one, then reads the cell's reports: the next ends
 * only once the last one's pod has left a report and a later report still
 * shows work waiting, so none is ended past what the waiting session
 * needed; for a check's pod, {@link CHECK_WORD_MS} after its pod left, since
 * the word that the check's pod took the room comes on another path. The oldest rest is the one a session came to, which an adoption
 * after a restart reads back from the store (`statusSince`), and a session
 * adopted less than `ADOPTED_VIEWERS_BACK_MS` ago is passed over, since
 * its viewers' pages haven't yet reconnected to say they are there. A pod that hasn't gone {@link ROOM_END_SETTLE_MS} after its end
 * holds the next back no longer. An ended session comes back at its next
 * wake, message or answer, as an idle-ended one does.
 */

/**
 * How long after the pod of a session ended for room has left its cell's
 * report a check's or a recording's pod still waiting holds the next end
 * back (AFK-14833). A session's wait comes in the report itself; a check
 * pod's comes from its agent's poll of it, every 3 s, and is told on
 * another path, so a report can show the room freed before the word that
 * the pod took it.
 */
export const CHECK_WORD_MS = 15_000;

/** How long the pod of a session ended for room holds the next end back, at most, while it hasn't left its cell's report. */
export const ROOM_END_SETTLE_MS = 2 * 60_000;

/**
 * A session waiting for room on a cell whose pool can't add a node, by its
 * job. `pool`, on a cell that reports its pools, is the one a session that
 * isn't a Do or a Verify waits on: only idle sessions on it are ended for it.
 */
export interface RoomWaiter {
  sessionId: string;
  job: string;
  pool?: Pool;
  /** A check's or a recording's pod's (AFK-14833): what it ends sessions for, read from no session. */
  roomFor?: { ref: null; job: CheckPodWait["job"] };
  /** A check's or a recording's pod's: whether it has fallen back to the cell's pool from a checks pool. */
  fellBack?: boolean;
}

type Pool = "burst" | "steady";

/**
 * The first session waiting for room on a cell whose pool can't add a node,
 * or null. First a Do or a Verify where the Dos' pool can't add a node
 * ({@link doRoomKept}): a pod of either Pending for room there (one no node
 * there could take aside, AFK-7391, which room freed can't place), else the
 * first Do afk holds in its queue for that cell because it would take the
 * reserve the cell keeps (`startRoom`'s `kept`). A Do held behind another
 * held Do, or for a full queue, waits behind one of those. Then any other
 * session's pod Pending for room there, a role wake's or a conversation's
 * (AFK-14628), where its own pool can't add a node either ({@link
 * otherPendingForRoom}): a new Do waits behind it (`finishHolds`), so it
 * must be placed for Dos to start. Last a landing's check pod or a journey
 * recording's Pending for room there (AFK-14833), which a new Do waits
 * behind too ({@link checkPodWaiting}). Null on a cell that hasn't
 * reported, or where nothing waits on a pool that can't add a node.
 */
export function roomWaiter(cellId: string, s: CellView = state): RoomWaiter | null {
  const report = s.reports.get(cellId);
  if (!report) return null;
  const work = doRoomKept(report) === null ? null : (pendingForRoom(report) ?? keptInQueue(cellId, s));
  return work ?? otherPendingForRoom(report) ?? checkPodWaiting(cellId, report, s);
}

/**
 * The first check's or recording's pod Pending for room on a cell's nodes
 * (AFK-14833), where no node more is coming for it: on a cell that sizes no
 * pool and keeps a reserve ({@link doRoomKept}), as the local sample's one
 * node, or on one whose Dos' pool is at its most nodes, where only idle
 * sessions on that pool end. It names its key as its session, and the
 * work it waits for as `roomFor`. One on a checks pool of its own holds no
 * session's room, so {@link endIdleForRoom} passes it by unless it has
 * fallen back to the cell's pool or the cell has no checks pool.
 */
function checkPodWaiting(cellId: string, report: CellSessionReport, s: CellView): RoomWaiter | null {
  const pools = report.budget.pools !== undefined;
  if (pools ? !poolAtMost(report) : doRoomKept(report) === null) return null;
  const first = [...(s.podWaits?.entries() ?? [])].find(([, w]) => w.cellId === cellId && w.waiting);
  if (!first) return null;
  const [key, w] = first;
  return { sessionId: key, job: w.job, roomFor: { ref: null, job: w.job }, fellBack: w.fellBack, ...(pools ? { pool: "burst" as const } : {}) };
}

/** The first Do's or Verify's pod Pending for room in a report, one no node there could take aside. */
function pendingForRoom(report: CellSessionReport): RoomWaiter | null {
  const x = report.sandboxes.find((x) => [waitsForRoom(x), isWork(x.job)].every(Boolean));
  return x ? { sessionId: x.session, job: x.job } : null;
}

/**
 * The first pod Pending for room in a report, one no node there could take
 * aside, where no node more is coming for it:
 * on a cell that sizes no pool, one that keeps a reserve ({@link
 * doRoomKept}), as the local sample's one node; on one that reports its
 * pools, where the pool the pod is on, the Dos' unless it names another, is
 * at its most nodes. Its pool comes with it, so only idle sessions there end.
 */
function otherPendingForRoom(report: CellSessionReport): RoomWaiter | null {
  const pools = report.budget.pools !== undefined;
  const stuck = (x: Sandbox) => (pools ? poolAtMost(report, poolOf(x)) : doRoomKept(report) !== null);
  const x = report.sandboxes.find((x) => [waitsForRoom(x), stuck(x)].every(Boolean));
  if (!x) return null;
  return pools ? { sessionId: x.session, job: x.job, pool: poolOf(x) } : { sessionId: x.session, job: x.job };
}

type Sandbox = CellSessionReport["sandboxes"][number];

/** Whether a session's pod is Pending for room, one no node there could take aside. */
function waitsForRoom(x: Sandbox): boolean {
  return [x.mode === "Running", x.waiting === "room", !x.nowhere].every(Boolean);
}

/** The pool a session's pod is on: the Dos' where it names none, as `onDosPool` reads it. */
function poolOf(x: Sandbox): Pool {
  return x.pool ?? "burst";
}

/** The first Do afk holds in its queue for a cell because it would take the reserve the cell keeps. */
function keptInQueue(cellId: string, s: CellView): RoomWaiter | null {
  const q = queuedDos(cellId, s).find((q) => startRoom(q, s) === "kept");
  return q ? { sessionId: q.sessionId, job: "do" } : null;
}

/** Whether a job is a Do's or a Verify's, the work a cell's idle sessions make room for. */
function isWork(job: string): boolean {
  return job === "do" || job === "verify";
}

/**
 * The sessions placed on a cell that aren't a Do's or a Verify's, which
 * {@link endIdleForRoom} may end: each pod on a node, waiting for nothing,
 * and on `pool` where one is named.
 */
export function placedBeside(cellId: string, s: CellView = state, pool?: Pool): string[] {
  const report = s.reports.get(cellId);
  if (!report) return [];
  const onPool = (x: Sandbox) => !pool || poolOf(x) === pool;
  return report.sandboxes.filter((x) => [x.mode === "Running", !!x.node, !x.waiting, !isWork(x.job), onPool(x)].every(Boolean)).map((x) => x.session);
}

/** What {@link endIdleForRoom} reads and acts through; a test hands in its own. */
export interface RoomEndWorld {
  view: CellView;
  live(sessionId: string): Pick<LiveSessionFace, "status" | "statusSince" | "adoptedAt" | "endForRoom"> | undefined;
  /** The ref of the todo a session is on, or null. */
  refOf(sessionId: string): Promise<string | null>;
  /** Whether a cell's agent places check pods on a checks pool of their own (AFK-14833). */
  checksPool(cellId: string): Promise<boolean>;
  now(): number;
}

const defaultWorld: RoomEndWorld = {
  view: state,
  live: (id) => liveSessions.get(id),
  async refOf(sessionId) {
    const record = await getSession(sessionId);
    if (record?.altitude !== "todo") return null;
    return (await getTodo(record.attachId))?.ref ?? null;
  },
  checksPool: async (cellId) => (await getCell(cellId))?.checksPool === true,
  now: () => Date.now(),
};

/** The last session each cell ended for room, until its pod has gone and a report after that came. */
type Ended = { sessionId: string; at: number; goneAt: number | null };

type Ends = { ended: Map<string, Ended>; busy: Set<string>; unhear?: () => void };
const g = globalThis as unknown as { __afkRoomEnds?: Ends };
const ends: Ends = (g.__afkRoomEnds ??= { ended: new Map(), busy: new Set() });

/**
 * Hear every cell's report (the coordinator's `onCellReport`, handed in by
 * the boot), and end idle sessions for room at each. A second load, as a
 * bundle's, takes the first one's place rather than hearing beside it.
 */
export function endIdleOnReports(onReport: (fn: (cellId: string) => void) => () => void): void {
  ends.unhear?.();
  ends.unhear = onReport((cellId) => void endIdleForRoom(cellId).catch((e) => log.warn("cells", `${cellId}: no idle session ended for room: ${(e as Error).message}`)));
}

/**
 * At a cell's report: where a session waits for room there and its pool
 * can't add a node ({@link roomWaiter}), end the oldest-rested idle role or exploration
 * session placed there that `endForRoom` lets end, one at a time as the
 * module's comment says. Returns the session it ended, or null.
 */
export async function endIdleForRoom(cellId: string, world: RoomEndWorld = defaultWorld): Promise<string | null> {
  if (ends.busy.has(cellId)) return null;
  ends.busy.add(cellId);
  try {
    const waiter = roomWaiter(cellId, world.view);
    if (!settled(cellId, world, waiter?.roomFor ? CHECK_WORD_MS : 0)) return null;
    return waiter && (await freesRoom(cellId, waiter, world)) ? await endOldestIdle(cellId, waiter, world) : null;
  } finally {
    ends.busy.delete(cellId);
  }
}

/**
 * Whether an idle session's end frees room for `waiter`: always for a
 * session's pod, and for a check's or a recording's only where it waits on
 * the cell's pool, having fallen back there or on a cell with no checks
 * pool (AFK-14833).
 */
async function freesRoom(cellId: string, waiter: RoomWaiter, world: RoomEndWorld): Promise<boolean> {
  if (!waiter.roomFor || waiter.fellBack) return true;
  return !(await world.checksPool(cellId));
}

/** End the oldest-rested idle session placed on a cell that `endForRoom` lets end, for `waiter`; the one it ended, or null. */
async function endOldestIdle(cellId: string, waiter: RoomWaiter, world: RoomEndWorld): Promise<string | null> {
  const now = world.now();
  const idle = placedBeside(cellId, world.view, waiter.pool)
    .map((id) => ({ id, live: world.live(id) }))
    .filter((c) => c.live?.status === "idle")
    .filter((c) => !adoptedLately(c.live!, now))
    .sort((a, b) => a.live!.statusSince - b.live!.statusSince);
  if (idle.length === 0) return null;
  const roomFor = waiter.roomFor ?? { ref: await world.refOf(waiter.sessionId), job: waiter.job };
  for (const c of idle) {
    if (!(await c.live!.endForRoom(roomFor))) continue;
    ends.ended.set(cellId, { sessionId: c.id, at: world.now(), goneAt: null });
    log.info("cells", `${cellId}: ended idle session ${c.id} to make room for ${waiter.roomFor ? `the ${waiter.job} pod` : `${roomFor.ref ?? "a"} ${waiter.job}`} (${waiter.sessionId}), its pool unable to add a node`);
    return c.id;
  }
  return null;
}

/**
 * Whether a session was adopted after a restart too lately for its viewers
 * to be known: their pages reconnect within `ADOPTED_VIEWERS_BACK_MS`, as
 * the idle hold reads them, so one is ended for room no sooner.
 */
function adoptedLately(live: { adoptedAt: number | null }, now: number): boolean {
  return live.adoptedAt !== null && now - live.adoptedAt < ADOPTED_VIEWERS_BACK_MS;
}

/** Whether the last session this cell ended for room no longer holds the next back ({@link holdsBack}). */
function settled(cellId: string, world: RoomEndWorld, word: number): boolean {
  const last = ends.ended.get(cellId);
  if (!last) return true;
  const there = world.view.reports.get(cellId)?.sandboxes.some((x) => x.session === last.sessionId && x.mode === "Running") ?? false;
  if (holdsBack(last, there, world.now(), word)) return false;
  ends.ended.delete(cellId);
  return true;
}

/**
 * Whether the last session a cell ended for room holds the next back: its
 * pod still in the report, until {@link ROOM_END_SETTLE_MS}; the first
 * report without it; and `word` after that.
 */
function holdsBack(last: Ended, there: boolean, now: number, word: number): boolean {
  if (there) return now - last.at < ROOM_END_SETTLE_MS;
  if (last.goneAt === null) {
    last.goneAt = now;
    return true;
  }
  return now - last.goneAt < word;
}

/** Forget what each cell ended for room: a test's fresh start. */
export function resetRoomEnds(): void {
  ends.ended.clear();
  ends.busy.clear();
}
