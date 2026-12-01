import { runningLandings } from "./store/bound/landings";
import { todosByIds } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { runningVerifications } from "./store/bound/verifications";
import { type Landing } from "./domain/chrome-status";
import { isLiveStatus, type StoredTodoMode } from "./domain/sessions";
import { onHub } from "./hub";
import { liveTodoSessionsOf, slotDos, type LiveSessionView } from "./ready";

/** A live Do holding a slot, as `slotDos` keeps it. */
export interface SlotDo {
  todoId: string;
  sessionId: string;
  isDo: boolean;
  answering: boolean;
}

/**
 * What holds a slot of the local cell's ceiling (AFK-2287): one count, read
 * by the ready sweep's headroom, the admission read behind a parked card's
 * queued reason, and the Working menu, so the three never disagree.
 */
export interface SlotHolders {
  /** Every live Do but one only answering (AFK-673). */
  dos: SlotDo[];
  /** The live Verify sessions (AFK-1746), by the todo each verifies. */
  verifies: { todoId: string; sessionId: string }[];
  /** The landings running short of their push whose asker is no live Do already counted. */
  landings: Landing[];
  /**
   * The pinned copies of afk running here as processes (AFK-1851), by name:
   * each a build and a server beside the board's, so each holds a slot as a
   * session does, and starts wait rather than pile up on the Mac.
   */
  copies: string[];
}

/** How many slots `holders` fill. */
export function slotsHeld(holders: SlotHolders): number {
  return holders.dos.length + holders.verifies.length + holders.landings.length + holders.copies.length;
}

/**
 * The running landings that hold a slot of their own: each but one whose
 * asker is a live Do already counted. Matched by the landing's ref, its
 * todo, as well as by session: a Do woken early, or one re-joining a landing
 * in flight, runs under another session than the one that queued it.
 */
export function landingsHoldingSlots(running: Landing[], dos: { sessionId: string; ref: string | null }[]): Landing[] {
  const refs = new Set(dos.flatMap((d) => (d.ref ? [d.ref] : [])));
  const sessions = new Set(dos.map((d) => d.sessionId));
  return running.filter((l) => !refs.has(l.ref) && !(l.sessionId && sessions.has(l.sessionId)));
}

/**
 * The live Verify sessions (AFK-1746): a Verify runs the suite and drives
 * the tier as a Do does, so it holds a slot, and its todo is not revived
 * under it.
 */
export async function liveVerifies(live: LiveSessionView[]): Promise<{ todoId: string; sessionId: string }[]> {
  const running = await runningVerifications();
  return running.length === 0 ? [] : liveVerifiesOf(live, running);
}

/** `liveVerifies` given the running verifications. */
function liveVerifiesOf(live: LiveSessionView[], running: { todoId: string; sessionId: string | null }[]): { todoId: string; sessionId: string }[] {
  const liveIds = new Set(live.filter((s) => isLiveStatus(s.status)).map((s) => s.id));
  return running.filter((v) => v.sessionId && liveIds.has(v.sessionId)).map((v) => ({ todoId: v.todoId, sessionId: v.sessionId! }));
}

/**
 * What `slotHolders` reads: the rows of the live sessions not `known`, the
 * running verifications, the running landings (none on a hub), and the
 * todos the live Dos are on, which match a landing to its Do.
 */
export interface SlotReads {
  rows: ReadonlyMap<string, { altitude: string; attachId: string; mode: StoredTodoMode | null }>;
  verifications: { todoId: string; sessionId: string | null }[];
  landings: Landing[];
  todos: ReadonlyMap<string, { ref: string }>;
}

/**
 * Who holds the local cell's slots now (AFK-2287). A landing's checks run
 * beside the Dos in Colima's VM, so a running one holds a slot until its
 * push; it never waits for one, since each repo lands one at a time. On a
 * hub, each cell's memory is its room, and a landing's check pod is counted
 * there already (AFK-1286), so no landing is read: its Verifies are still,
 * since the sweep revives no todo under its live Verify.
 */
export async function slotHolders(live: LiveSessionView[]): Promise<SlotHolders> {
  const unknown = live.filter((s) => isLiveStatus(s.status) && !s.known).map((s) => s.id);
  // sessionsByIds makes no statement for no ids.
  const [rows, verifications, landings] = await Promise.all([sessionsByIds(unknown), runningVerifications(), landingsHere()]);
  const todos = landings.length > 0 ? await todosByIds(slotDos(liveTodoSessionsOf(live, rows)).map((d) => d.todoId)) : new Map();
  return slotHoldersOf(live, { rows, verifications, landings, todos });
}

/** The running landings, which hold the local cell's slots: none on a hub, whose cells' room is memory. */
export async function landingsHere(): Promise<Landing[]> {
  return onHub() ? [] : await runningLandings();
}

/**
 * `slotHolders` given what it reads (AFK-2177): the one count, for a read
 * that has those rows already, as the Working menu does.
 */
export function slotHoldersOf(live: LiveSessionView[], reads: SlotReads): SlotHolders {
  const dos = slotDos(liveTodoSessionsOf(live, reads.rows));
  const verifies = liveVerifiesOf(live, reads.verifications);
  // A copy is a cluster environment its cell's room counts, never a slot (AFK-2282).
  const copies: string[] = [];
  if (reads.landings.length === 0) return { dos, verifies, landings: [], copies };
  const landings = landingsHoldingSlots(
    reads.landings,
    dos.map((d) => ({ sessionId: d.sessionId, ref: reads.todos.get(d.todoId)?.ref ?? null })),
  );
  return { dos, verifies, landings, copies };
}
