import { clientsOfCell } from "../store/bound/cells";
import { productsByIds, todosByIds } from "../store/bound/products";
import { recordOomKill, sessionCgroupPeak } from "../store/bound/resource-use";
import { repricePreempted } from "../store/bound/gateway-log";
import { appendSessionEvent, getSession, lastCellStartBySession, sessionsByIds, sessionMovedBytes, setSessionMovedBytes } from "../store/bound/sessions";
import type { SessionJob } from "../domain/jobs";
import type { Product } from "../domain/products";
import type { Todo } from "../domain/todos";
import { type HarnessSession } from "../domain/sessions";
import { liveLink } from "../runner-link";
import { evalEndsWithSession, revokeGatewayTokens } from "../gateway/revocations";
import { killSwitchEngaged } from "../kill-switch-engaged";
import { forMemory, movedLine, podEndPayload, raisedBytes } from "./moves";
import { grownBytes, sessionUse } from "./cluster";
import type { CellOomKill, CellPodEnd, CellResized, CellSessionReport, MoveReason, SandboxVerdict, SessionResize } from "./types";
import { log } from "../log";
import { liveSessions } from "../live-sessions";
import { killedWords } from "../memory-peak";
import { SERVICE_PREFIX } from "../pod-peaks";
import { sidecarOomMessage } from "../wakes";
import { transcriptWrittenAt } from "./transcripts";
import { ADOPT_GRACE_MS, booting, bootLost, g, reportedHere, startedAt, state } from "./session-state";
import { clampedSize, clientOf, largestHeld, placementOf, sessionCap } from "./session-sizes";
import { neverHeld } from "./session-room";
import { REFUSAL_SKEW_MS, sidecarBytes } from "./session-dispatch";

/**
 * Sessions in cells: what becomes of each Sandbox a cell holds (AFK-5965,
 * out of `sessions.ts`): keeps, suspends and deletes each poll, in-place
 * resizes, OOM kills, and pod ends with the move they may make.
 */

// ---------------------------------------------------------------------------
// What becomes of each Sandbox a cell holds.

/**
 * How long a Sandbox that isn't a Do's on an open todo is kept suspended,
 * counted from each suspension (AFK-5153): long enough that a reply or a
 * role's next wake resumes it on its own disk. Past it the hub holds its
 * transcript, which a resume restores on a fresh disk, so only its working
 * files go with it.
 */
export const KEEP_ENDED_MS = 2 * 3600_000;

/** How long one is kept past that while the hub holds no transcript from its latest life (AFK-5153): from the session's making, the keep it had before. */
export const KEEP_UNSAVED_MS = 14 * 24 * 3600_000;

/** How long a look that found no transcript stands before the hub looks again. */
const SAVED_LOOK_MS = 10 * 60_000;

/** The most Sandboxes one poll deletes for their keep running out (AFK-5153), so a backlog goes over a few polls rather than holding one. */
export const KEEP_DELETES_PER_POLL = 50;

/** A research pod's verdict, null where this hub doesn't know it (`research.ts`'s `researchVerdict`, which the coordinator hands in, AFK-5217). */
export type ResearchVerdict = (id: string, now: number) => SandboxVerdict["mode"] | null;

/**
 * Running while its runner is live, starting or booting; suspended while it may come
 * back (a Do on an open todo, resting or parked; any other for {@link KEEP_ENDED_MS}
 * from its suspension, longer while the hub holds no transcript from its latest
 * life); deleted once it can't, once its start failed, or once its client is
 * no longer this cell's.
 */
export async function sandboxVerdicts(cellId: string, report: CellSessionReport, researchVerdict: ResearchVerdict, now = Date.now()): Promise<SandboxVerdict[]> {
  const judged = await judgeSandboxes(cellId, report, researchVerdict, now);
  await judged.carry();
  return judged.verdicts;
}

/** A poll's verdicts, and what they do on the hub, done only once an answer carries them (AFK-5322). */
export interface JudgedSandboxes {
  verdicts: SandboxVerdict[];
  carry: () => Promise<void>;
}

/**
 * The verdicts {@link sandboxVerdicts} gives, judged now, with the acts they
 * make kept in `carry`: a keep started or ended, a stopped session's gateway
 * tokens revoked and a deleted one's eval ended. An answer that goes without
 * the verdicts makes none of them, so the next poll judges as though this one
 * never had.
 */
export async function judgeSandboxes(cellId: string, report: CellSessionReport, researchVerdict: ResearchVerdict, now = Date.now()): Promise<JudgedSandboxes> {
  const served = new Set((await clientsOfCell(cellId)).map((c) => c.id));
  // Under the kill switch (AFK-1062) nothing runs: not a booting pod, nor one
  // a restarted hub would otherwise leave running while its runner says hello.
  const stopped = (await killSwitchEngaged()) !== null;
  forgetKeeps(now);
  const verdicts: SandboxVerdict[] = [];
  const acts: Act[] = [];
  const judge = { served, rows: await pollRows(report), researchVerdict, kept: new Keeps(now, acts), now };
  for (const s of report.sandboxes) {
    let mode = await modeOf(s, judge, acts);
    if (stopped && mode === "Running") mode = s.job === "research" ? "Delete" : "Suspended";
    // A running session's gateway token goes with its pod (AFK-1000): a
    // resume boots with a new one, issued after this.
    if (s.mode === "Running" && mode !== "Running") acts.push(() => revokeGatewayTokens(s.session, now));
    // Its eval's outlives a suspension, never the session's end (AFK-7672),
    // whatever mode the cell reported: a preempted Do sits Suspended.
    if (mode === "Delete") acts.push(() => evalEndsWithSession(s.session, now));
    verdicts.push({ session: s.session, mode });
  }
  return { verdicts, carry: () => carryActs(acts) };
}

/** An act a verdict makes on the hub once an answer carries it. */
type Act = () => void | Promise<void>;

async function carryActs(acts: Act[]): Promise<void> {
  for (const act of acts) await act();
}

interface Judge {
  served: Set<string>;
  rows: PollRows;
  researchVerdict: ResearchVerdict;
  kept: Keeps;
  now: number;
}

/** One Sandbox's mode, the keep it starts or ends put in `acts`. */
async function modeOf(s: CellSessionReport["sandboxes"][number], judge: Judge, acts: Act[]): Promise<SandboxVerdict["mode"]> {
  const verdict = verdictOf(s, judge);
  if (verdict === "Kept") return judge.kept.past(s.session);
  if (verdict === "Running") acts.push(() => void state.suspended!.delete(s.session));
  else if (verdict === "Suspended" && startsKeep(s, judge)) acts.push(() => startKeep(s.session, { since: judge.now }));
  return verdict;
}

/** Whether a suspended Sandbox's keep starts at this suspension: not yet started, and any but a Do's on an open todo or a research pod's, whose keeps count from nothing. */
function startsKeep(s: CellSessionReport["sandboxes"][number], judge: Judge): boolean {
  if (state.suspended!.has(s.session) || s.job === "research") return false;
  return judge.rows.sessions.get(s.session)?.altitude !== "todo";
}

/** A keep started, where no other poll's answer started one since. */
function startKeep(session: string, keep: { since: number; saved?: { at: number; yes: boolean } }): void {
  if (!state.suspended!.has(session)) state.suspended!.set(session, keep);
}

/**
 * The sessions a cell should grow where they are (AFK-2628): under its
 * Kubernetes placement, on a cluster its probe found resizes in place, each
 * running session whose container holds more than it asks, raised as
 * {@link grownBytes} says, never past its node, nor past what it may ask
 * ({@link sessionCap}). Whether its node has room is
 * the kubelet's to say; a session already asked that much isn't asked again
 * until it grows a further step.
 */
export function resizeOrders(cellId: string, report: CellSessionReport, now = Date.now()): SessionResize[] {
  // A session gone from its cell is forgotten here, the raise it took kept on its row.
  const held = new Set(report.sandboxes.map((s) => s.session));
  for (const [session, g] of state.grown) if (g.cellId === cellId && !held.has(session)) state.grown.delete(session);
  if (state.clusters.get(cellId)?.resize !== true) return [];
  const out: SessionResize[] = [];
  for (const s of report.sandboxes) {
    if (s.mode !== "Running" || !s.memoryBytes) continue;
    const use = sessionUse(s.session, now);
    if (use === null) continue;
    const to = grownBytes(use, s.memoryBytes, growCap(cellId, s.job as SessionJob));
    if (to === null || to <= (state.grown.get(s.session)?.bytes ?? 0)) continue;
    state.grown.set(s.session, { cellId, bytes: to });
    out.push({ session: s.session, memoryBytes: to });
  }
  return out;
}

/** The most a session grows to where it is: what it may ask (AFK-10860), so a Do grows no further into the reserve than a clamp would take it, else its node. */
function growCap(cellId: string, job: SessionJob): number | null {
  return sessionCap(cellId, job) ?? largestHeld(cellId, job);
}

/**
 * What became of the resizes a cell was asked (AFK-2628). One applied is
 * what the session asks from then on, kept as a move's raise is, so its
 * revival asks it too; the rest are only said. Only what this hub asked of
 * this cell counts.
 */
export async function recordResized(cellId: string, resized: CellResized[]): Promise<void> {
  for (const r of resized) {
    // Only a resize this hub asked of this cell: an agent can't raise another cell's session.
    const asked = state.grown.get(r.session);
    if (asked?.cellId !== cellId || r.memoryBytes > asked.bytes) continue;
    if (r.outcome === "applied") {
      const had = await sessionMovedBytes(r.session);
      if (had === null || r.memoryBytes > had) await setSessionMovedBytes(r.session, r.memoryBytes);
    }
    log.info("cells", `${cellId}: session ${r.session}'s resize in place to ${Math.round(r.memoryBytes / 2 ** 20)} MiB: ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
  }
}

/**
 * A cell's sessions' OOM kills (AFK-1291), onto each one's record: only a
 * session whose client the cell serves, as its verdicts are judged. A
 * service's first kill on its life is told to the session, which runs on
 * past it (AFK-9965); its own container's kill takes the session with it,
 * and its revive says so.
 */
export async function recordCellOomKills(cellId: string, kills: CellOomKill[]): Promise<number> {
  if (kills.length === 0) return 0;
  const served = new Set((await clientsOfCell(cellId)).map((c) => c.id));
  let recorded = 0;
  for (const k of kills) {
    const row = await getSession(k.session);
    if (!row) continue;
    const { clientId } = await clientOf(row);
    if (!clientId || !served.has(clientId)) continue;
    // On the life it ended, as its pod's end is (AFK-6483).
    const held = await recordOomKill(k.session, { container: k.container, at: k.at, limitBytes: k.limitBytes, exitCode: k.exitCode });
    if (held === "first" && k.container.startsWith(SERVICE_PREFIX)) await tellServiceKilled(k);
    recorded++;
  }
  return recorded;
}

/** The event a service's kill is told under, which the transcript shows as a line (AFK-9965). */
export const SIDECAR_OOM_EVENT = "sidecar_oom";

/**
 * Tell a live session one of its services was killed at its memory limit
 * (AFK-9965). One no runner holds is only recorded: its pod's services went
 * with it, or come up afresh beside the revive.
 */
async function tellServiceKilled(k: CellOomKill): Promise<void> {
  const live = liveSessions.get(k.session);
  if (!live) return;
  const killed = killedWords({ reason: "OOMKilled", exitCode: k.exitCode ?? undefined, limitBytes: k.limitBytes })!;
  const service = k.container.slice(SERVICE_PREFIX.length);
  const line = `its service ${service} (${k.container}) stopped: ${killed}, and its pod started it again`;
  await live
    .sendPlatformMessage(sidecarOomMessage(k.container, service, killed), { type: SIDECAR_OOM_EVENT, payload: { line, container: k.container, at: k.at, limitBytes: k.limitBytes } })
    .catch((e) => log.warn("cells", `session ${k.session} was not told its ${k.container}'s OOM kill: ${(e as Error).message}`));
}

/**
 * A session's move (AFK-2624): why its pod went, in the kubelet's words for
 * an eviction where its cell sent them (AFK-4728), what it asks for now, and
 * why no node can hold that, where none can.
 */
export interface PodMove {
  sessionId: string;
  reason: MoveReason;
  message: string | null;
  asksBytes: number;
  never: string | null;
  line: string;
}

/** `move`: the move a fresh end makes, an end this hub hears in time to act on, which a session starting now (its own revive took the pod) is not; null on any other. */
type PodEndHandler = (end: CellPodEnd, move: PodMove | null) => Promise<void>;

const podEndHandlers: PodEndHandler[] = ((globalThis as { __afkPodEndHandlers?: PodEndHandler[] }).__afkPodEndHandlers ??= []);

/**
 * Who hears a session's pod end, and its move where it is one: the session
 * manager, which records it through a live session's own chain, and ends a
 * moved session's runner and revives it. The newest module's alone.
 */
export function onPodEnd(handler: PodEndHandler): void {
  podEndHandlers.splice(0, podEndHandlers.length, handler);
}

/** The pod ends already recorded, by key, kept a day: an agent sends one until it hears it was taken. */
const podEndsSeen: Map<string, number> = ((globalThis as { __afkPodEndsSeen?: Map<string, number> }).__afkPodEndsSeen ??= new Map());

/** A session pod's own container, as the cell agent's template names it: the one whose OOM kill a pod's end reports. */
const SESSION_CONTAINER = "session";

/** A pod end older than this is recorded, but moves nothing: its session is long since handled. */
export const MOVE_FRESH_MS = 15 * 60_000;

/**
 * A cell's session pods' ends (AFK-2624). Each is recorded on its session as
 * `pod_ended`, wherever it happened. A fresh one is also a move: the session
 * asks, for the rest of its life, what the move calls for, and the session
 * manager revives it, whether or not the cell has reported to this hub yet
 * (a move needs no report). Only a session
 * whose client the cell serves, as its OOM kills are judged; a session
 * starting now is one this hub's own revive took the pod from, unless the
 * pod is the one its start asked for (AFK-9367), whose end its start hears
 * and asks its cell again. The keys
 * returned are those the agent may stop sending.
 */
export async function recordPodEnds(cellId: string, ends: CellPodEnd[], now = Date.now()): Promise<string[]> {
  const taken: string[] = [];
  if (ends.length === 0) return taken;
  for (const [key, at] of podEndsSeen) if (now - at > 24 * 60 * 60_000) podEndsSeen.delete(key);
  const served = new Set((await clientsOfCell(cellId)).map((c) => c.id));
  for (let end of ends) {
    if (podEndsSeen.has(end.key)) {
      taken.push(end.key);
      continue;
    }
    const row = await getSession(end.session);
    const clientId = row ? (await clientOf(row)).clientId : null;
    if (!row || !clientId || !served.has(clientId)) {
      taken.push(end.key);
      continue;
    }
    podEndsSeen.set(end.key, now);
    taken.push(end.key);
    end = await withPreemptorJob(end);
    // Its pod gone, no OOM poll may see the kill (AFK-6483): the end's own is
    // its session container's, at its limit, on the life it ended.
    if (end.reason === "oom_killed") {
      await recordOomKill(end.session, { container: SESSION_CONTAINER, at: end.at, limitBytes: end.limitBytes, exitCode: null }).catch((e) =>
        log.warn("cells", `session ${end.session}'s OOM kill was not recorded: ${(e as Error).message}`),
      );
    }
    const fresh = now - Date.parse(end.at) <= MOVE_FRESH_MS && !state.starting.has(end.session) && !booting(end.session, now);
    const move = fresh ? await moveOf(cellId, row, end) : null;
    if (podEndHandlers.length === 0) await appendSessionEvent(end.session, "pod_ended", podEndPayload(end));
    for (const handler of podEndHandlers) await handler(end, move).catch((e) => log.error("cells", `session ${end.session}'s pod end (${end.reason}): ${(e as Error).message}`));
    // A pod its start asked for, lost before its runner said hello (AFK-9367): told once its end is recorded, the start asks its cell again now.
    if (!fresh) bootLost(cellId, end);
    // The calls the preemption cut, if their lines are in already, are priced again (AFK-7292).
    if (end.reason === "preempted")
      await repricePreempted([end.session], [{ session: end.session, at: end.at }]).catch((e) =>
        log.warn("cells", `session ${end.session}'s preempted calls were not priced again: ${(e as Error).message}`),
      );
  }
  return taken;
}

/**
 * A preempted end's preemptor with its session's job in place of its id
 * (AFK-14624): what pod_ended records, and never a session of another
 * client's by name. A session no longer stored is a session still.
 */
async function withPreemptorJob(end: CellPodEnd): Promise<CellPodEnd> {
  const p = end.preemptor;
  if (!p?.session) return end;
  const { session, ...rest } = p;
  const job = await getSession(session).then(
    (r) => r?.job,
    () => undefined,
  );
  return { ...end, preemptor: { ...rest, ...(job ? { job } : {}) } };
}

/**
 * A session stalled for memory (AFK-3602), moved by the hub as a fresh pod
 * end of its own, `pressure`: under its cell's Kubernetes placement it asks
 * the raised size, as after an eviction for memory, and the session manager
 * loses its runner and revives it, whose start suspends the stalled pod.
 * Where its cell has not reported to this hub, or it runs in no cell,
 * nothing. `words` say how
 * stalled, as the moved line gives them. Whether it moved.
 */
export async function movePressured(sessionId: string, words: string, now = Date.now()): Promise<boolean> {
  return hubMove(sessionId, "pressure", words, now);
}

/**
 * A session whose own disk filled (AFK-9717), moved by the hub as a fresh pod
 * end of its own, `disk_full`, where emptying /tmp frees enough: at the size
 * it had, and the revive's start suspends the old pod, so the new one's
 * `afk-tmp` empties /tmp. Only under its cell's Kubernetes placement, as
 * {@link movePressured}. `words` say what held the disk. Whether it moved.
 */
export async function moveDiskFull(sessionId: string, words: string, now = Date.now()): Promise<boolean> {
  return hubMove(sessionId, "disk_full", words, now);
}

/** A move of the hub's own, `pressure` or `disk_full`, through the cell's pod ends. */
async function hubMove(sessionId: string, reason: "pressure" | "disk_full", words: string, now: number): Promise<boolean> {
  const cellId = await placementOf(sessionId).then(
    (p) => p.cellId,
    () => null,
  );
  if (!cellId || !reportedHere(cellId)) return false;
  const at = new Date(now).toISOString();
  const end: CellPodEnd = { key: `${sessionId}/${reason}/${at}`, session: sessionId, reason, at, limitBytes: null, message: words };
  await recordPodEnds(cellId, [end], now);
  return true;
}

/** What a session's pod end makes of it: the size it asks from now on, kept on its row, and its moved line. */
async function moveOf(cellId: string, row: HarnessSession, end: CellPodEnd): Promise<PodMove> {
  const p = await placementOf(row.id);
  // A clamped size is raised from what it would have asked (AFK-10860), and asks at most what the cell gives.
  let asks = p.clampedFrom ?? p.size.memoryBytes;
  const message = end.message ?? null;
  // Before the cell's first report to this hub no node's size is known, so a
  // raise would be uncapped and kept for the session's life: none is kept,
  // and its revive asks what its placement asks once the report comes (AFK-11053).
  if (forMemory(end.reason, message) && reportedHere(cellId)) {
    const peak = await sessionCgroupPeak(row.id).catch(() => null);
    // The limit it was killed at is its session container's, which its
    // sidecars' share came off (AFK-6479): its pod's is that and theirs.
    const oom = end.reason === "oom_killed" && end.limitBytes ? end.limitBytes + (await sidecarBytes(p).catch(() => 0)) : null;
    asks = raisedBytes(asks, { peakBytes: peak, oomLimitBytes: oom }, largestHeld(cellId, row.job));
    await setSessionMovedBytes(row.id, asks);
  }
  const sized = clampedSize(cellId, row.job, { ...p.size, memoryBytes: asks });
  const never = neverHeld(cellId, p.cellName, row.job, sized);
  return { sessionId: row.id, reason: end.reason, message, asksBytes: sized.memoryBytes, never, line: movedLine(end.reason, message, sized.memoryBytes, never) };
}

/** A Sandbox's verdict, or `Kept` where its keep has run out and the hub's transcript decides it. */
/** What one poll's verdicts read of the store (AFK-4375): each Sandbox's session, its todo and its product, one read each whatever the Sandbox count. */
interface PollRows {
  sessions: Map<string, HarnessSession>;
  todos: Map<string, Todo>;
  products: Map<string, Product>;
}

async function pollRows(report: CellSessionReport): Promise<PollRows> {
  const sessions = await sessionsByIds(report.sandboxes.filter((s) => s.job !== "research").map((s) => s.session));
  const rows = [...sessions.values()];
  const todos = await todosByIds(rows.filter((r) => r.altitude === "todo").map((r) => r.attachId));
  const products = await productsByIds([...rows.filter((r) => r.altitude === "product").map((r) => r.attachId), ...[...todos.values()].map((t) => t.productId)]);
  return { sessions, todos, products };
}

/** The client a session works for, as {@link clientOf} says, from a poll's rows. */
function clientIn(row: HarnessSession, rows: PollRows): string | null {
  const productId = row.altitude === "product" ? row.attachId : row.altitude === "todo" ? (rows.todos.get(row.attachId)?.productId ?? null) : null;
  if (productId) return rows.products.get(productId)?.clientId ?? null;
  return row.altitude === "client" ? row.attachId : null;
}

function verdictOf(s: CellSessionReport["sandboxes"][number], judge: Pick<Judge, "served" | "rows" | "researchVerdict" | "now">): SandboxVerdict["mode"] | "Kept" {
  const { served, rows, researchVerdict, now } = judge;
  // A research pod (AFK-1007) lives while its parent's pod runs; one this hub doesn't know is deleted.
  if (s.job === "research") return researchVerdict(s.session, now) ?? "Delete";
  const row = rows.sessions.get(s.session);
  if (!row) return "Delete";
  const clientId = clientIn(row, rows);
  if (!clientId || !served.has(clientId)) return "Delete";
  const live = liveLink(s.session);
  if (state.starting.has(s.session) || booting(s.session, now) || (live && live.pull)) return "Running";
  if (s.mode === "Running" && now - startedAt < ADOPT_GRACE_MS) return "Running";
  if (row.altitude === "todo") {
    const todo = rows.todos.get(row.attachId);
    if (todo?.state !== "open") return "Delete";
    // A Do's disk holds its working files; one the cloud refused holds nothing (AFK-5153).
    return state.failed!.get(s.session)?.disk ? "Delete" : "Suspended";
  }
  if (state.failed!.get(s.session)?.disk) return "Delete";
  if (now - Date.parse(row.createdAt) >= KEEP_UNSAVED_MS) return "Delete";
  // Its keep counted from this suspension, which a failed start ends at once (AFK-5153), started where the answer carries it.
  const since = state.suspended!.get(s.session)?.since ?? now;
  return state.failed!.has(s.session) || now - since >= KEEP_ENDED_MS ? "Kept" : "Suspended";
}

/** What becomes of the Sandboxes whose keep ran out at one poll (AFK-5153): each deleted where the hub holds its transcript, up to {@link KEEP_DELETES_PER_POLL}. */
class Keeps {
  private deletes = 0;
  constructor(
    private readonly now: number,
    private readonly acts: Act[],
  ) {}

  async past(session: string): Promise<SandboxVerdict["mode"]> {
    if (this.deletes >= KEEP_DELETES_PER_POLL) return "Suspended";
    const keep = state.suspended!.get(session) ?? { since: this.now };
    if (!state.suspended!.has(session)) this.acts.push(() => startKeep(session, keep));
    if (!keep.saved?.yes && (!keep.saved || this.now - keep.saved.at >= SAVED_LOOK_MS)) keep.saved = { at: this.now, yes: await transcriptSaved(session, state.failed!.get(session)?.startedAt) };
    if (!keep.saved.yes) return "Suspended";
    this.deletes++;
    this.acts.push(() => {
      state.suspended!.delete(session);
      state.failed!.delete(session);
    });
    return "Delete";
  }
}

/**
 * Whether the hub holds a session's transcript from its latest life
 * (AFK-5153): written since its newest start in a cell. A runner puts it
 * only at a clean end, so after an OOM kill, or a put while the hub was
 * away, its disk holds the only copy. A session that never booted its CLI
 * has nothing to resume, so nothing to keep. A start that failed at
 * `failedFrom` ran no CLI, so the life before it is its latest.
 */
async function transcriptSaved(sessionId: string, failedFrom?: number): Promise<boolean> {
  const row = await getSession(sessionId);
  if (!row?.cliSessionId) return true;
  const written = await transcriptWrittenAt(sessionId, row.cliSessionId);
  if (written === null) return false;
  const before = failedFrom === undefined ? undefined : new Date(failedFrom - REFUSAL_SKEW_MS).toISOString();
  const started = (await lastCellStartBySession([sessionId], before))[sessionId];
  return !started || written >= Date.parse(started);
}

/** A day past its longest keep, a session the hub last saw suspended, or whose start failed, is forgotten: its Sandbox is long gone. */
function forgetKeeps(now: number): void {
  for (const [session, k] of state.suspended!) if (now - k.since > KEEP_UNSAVED_MS + 24 * 3600_000) state.suspended!.delete(session);
  for (const [session, f] of state.failed!) if (now - f.at > KEEP_UNSAVED_MS + 24 * 3600_000) state.failed!.delete(session);
}
