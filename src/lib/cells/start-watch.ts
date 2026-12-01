import type { ClockSpec } from "../clock";
import type { InboxItem } from "../domain/activity";
import { nudge } from "../live";
import { log } from "../log";
import { ROLE_LABEL, SESSION_JOBS } from "../domain/jobs";
import type { PauseStrength } from "./types";

/**
 * A cell that stops starting sessions, watched (AFK-4410). On 2 Nov 2026
 * most starts in Dev Squad's cell failed for hours and nobody knew: afk's
 * alerts wake the ops manager, whose own session couldn't start either. So
 * the hub's server watches its own starts in each cell, and the Inbox says
 * so to the Admins, pushed like any new item, with no session involved.
 *
 * `dispatchToCell` (`sessions.ts`) tells this module each start's steps: the
 * cell asked for its pod, the cell's report of the pod waiting, the runner's
 * hello, its first turn, and a failure by the stage it happened at. A start
 * stays watched past its hello until its first turn (AFK-4627), so one whose
 * session ends between the two fails its cell too. The leader holds it in
 * memory, and the tick keeps each cell's watch in the store's settings
 * ({@link KEPT_KEY}, AFK-4735), so a restart or a new leader takes the alert
 * up where it stood: the same item, with the same `at`, back well inside
 * `INBOX_RETURN_MS`, which pushes nothing new. A start in flight isn't kept,
 * since one whose session ended while the hub was down would go overdue and
 * raise an outage nobody had; an overdue start has already marked its cell,
 * which keeps the alert up and times the lift.
 *
 * - **Up**, in a quiet cell, where no start reached its first turn in the
 *   last {@link WEIGH_WINDOW_MS}, once two starts there fail within
 *   {@link FAILURE_WINDOW_MS} of each other, both after the last lift, or a
 *   start goes overdue: no hello {@link OVERDUE_MS} after the cell was asked, or after a
 *   conversation or a role wake began waiting in afk for its client's
 *   sessions pods (AFK-7832), leaving out the time
 *   the cell reported its pod waiting for room. Time waiting for a node
 *   counts, so a node that never comes is caught; room is an ordinary busy
 *   day's backpressure, not an outage. A pod the cell reports `nowhere`
 *   (AFK-7391), which no node there could take however much room freed,
 *   counts as one waiting for a node (AFK-7447): only a fix of ours frees
 *   it, as on 15 Nov 2026, when resumed Sandboxes kept a selector no pool
 *   carried for six hours and the alert stayed down. Such a start raises it
 *   whatever else the cell starts.
 * - **Up**, in a busy cell, where starts reached their first turn in the
 *   last {@link WEIGH_WINDOW_MS}, only once the starts that failed there in
 *   it and the starts overdue now are two or more and outnumber those first
 *   turns, across the cell or within one job (AFK-9122). A busy cell fails
 *   or slows the odd start every hour, and from 3 to 22 Nov 2026 the quiet
 *   cell's figures pushed about one slow Do while 21 other starts came up;
 *   a quota that refuses most new pods still outnumbers what gets through.
 * - **Lifted** once a start there reaches its first turn after the last
 *   failure or overdue start, and none fails or goes overdue for the
 *   {@link QUIET_MS} after it.
 * - A cell a person paused raises and lifts it as any other (AFK-5154): at
 *   every strength some sessions still start there (Verifies, the managers
 *   an event wakes, sessions people start), and one failing is as unseen as
 *   anywhere. The pause changes only the words, which say it and what
 *   still starts there.
 *
 * Only the clock's tick raises or lifts it, every {@link START_WATCH_MS},
 * since only the tick reads from the store whether a person paused the cell.
 *
 * One item per cell, keyed by the cell, which the Inbox push sends once per
 * outage: an alert has no appearance of its own, and one back within
 * `INBOX_RETURN_MS` is the same item.
 */

export const FAILURE_WINDOW_MS = 30 * 60_000;
export const OVERDUE_MS = 10 * 60_000;
export const QUIET_MS = 10 * 60_000;
export const START_WATCH_MS = 30_000;
/** How far back a busy cell's first turns, failures and overdue starts are weighed against each other (AFK-9122). */
export const WEIGH_WINDOW_MS = 15 * 60_000;

/**
 * How a start failed, by where in `dispatchToCell` it did:
 * - `hello`: its runner never said hello within the hub's wait;
 * - `admission`: no room came free in the cell within admission's wait;
 * - `pod`: the cell couldn't make its pod;
 * - `refused`: the cell reported its pod refused (AFK-4374);
 * - `disk`: the cell reported its disk refused by the cloud (AFK-5153);
 * - `ended`: its runner said hello, then its session ended before its first
 *   turn without the hub asking it to (AFK-4627): its runner unheard, its
 *   pod gone, or its CLI exiting.
 */
export type StartFailureKind = "hello" | "admission" | "pod" | "refused" | "disk" | "ended";

interface Start {
  cellId: string;
  /** The session's job ("do", "verify", ...), where its dispatch said it; null otherwise. */
  job: string | null;
  askedAt: number;
  /** Time its cell has reported its pod waiting for room, closed intervals only. */
  roomMs: number;
  /** Since when its cell has reported it waiting for room; null while it doesn't. */
  roomSince: number | null;
  /** When its runner said hello; null until it does. A helloed start is never overdue. */
  helloAt: number | null;
  /** Whether its cell last reported its pod placeable on no node (AFK-7447). */
  nowhere: boolean;
}

interface Failure {
  at: number;
  kind: StartFailureKind;
  reason: string | null;
  /** Its start's job, where known; a watch kept before AFK-9122 has none. */
  job?: string | null;
}

/** A start there that reached its first turn, by job: what a busy cell's failures are weighed against. */
interface Turn {
  at: number;
  job: string | null;
}

interface CellWatch {
  name: string;
  failures: Failure[];
  /** First turns there in the last {@link WEIGH_WINDOW_MS}. */
  turns: Turn[];
  lastFirstTurnAt: number | null;
  /** The last failure, or the last moment a start there was seen overdue. */
  badAt: number | null;
  /** The first turn there after `badAt`: what the lift counts from. */
  turnAfterBad: number | null;
  /** When the alert went up; null while it is down. */
  upSince: number | null;
  /** When starts stopped reaching a first turn, as the alert went up: the item's `at`. */
  stoppedAt: number | null;
  /** When it last lifted: failures before it don't raise it again. */
  liftedAt: number | null;
  /** How hard a person paused the cell, from the store at the last tick; null while it runs. Words only. */
  pause: PauseStrength | null;
}

interface State {
  starts: Map<string, Start>;
  cells: Map<string, CellWatch>;
  /** When this server began watching: "no first turn on record" counts from here. */
  since: number;
}

const g = globalThis as unknown as { __afkCellStartWatch?: State; __afkCellStartKept?: { restored: boolean; written: string | null } };

function state(): State {
  return (g.__afkCellStartWatch ??= { starts: new Map(), cells: new Map(), since: Date.now() });
}

/** For tests: forget everything, watching from `since`. */
export function resetStartWatchForTests(since = Date.now()): void {
  g.__afkCellStartWatch = { starts: new Map(), cells: new Map(), since };
  g.__afkCellStartKept = undefined;
}

function newCell(name: string): CellWatch {
  return { name, failures: [], turns: [], lastFirstTurnAt: null, badAt: null, turnAfterBad: null, upSince: null, stoppedAt: null, liftedAt: null, pause: null };
}

function cellOf(cellId: string, name?: string): CellWatch {
  const cells = state().cells;
  let c = cells.get(cellId);
  if (!c) {
    c = newCell(name ?? cellId);
    cells.set(cellId, c);
  } else if (name) c.name = name;
  return c;
}

function markBad(c: CellWatch, at: number): void {
  if (c.badAt === null || at > c.badAt) c.badAt = at;
  if (c.turnAfterBad !== null && c.turnAfterBad <= c.badAt) c.turnAfterBad = null;
}

/** How long a start has gone without a hello, leaving out its room waits. */
function waited(s: Start, now: number): number {
  return now - s.askedAt - s.roomMs - (s.roomSince !== null ? now - s.roomSince : 0);
}

/** The cell was asked for this start's pod. A start asked again (a warm claim gone cold) keeps its first ask. */
export function startAsked(cellId: string, cellName: string, sessionId: string, now = Date.now(), job: string | null = null): void {
  cellOf(cellId, cellName);
  if (state().starts.get(sessionId)?.cellId === cellId) return;
  state().starts.set(sessionId, { cellId, job, askedAt: now, roomMs: 0, roomSince: null, helloAt: null, nowhere: false });
}

/**
 * A conversation or a role wake waits in afk for its client's sessions pods
 * (AFK-7832): watched from now, as if its pod were asked for, so one waiting
 * past {@link OVERDUE_MS} is overdue. Its ask, once it comes, keeps this as
 * its first.
 */
export function startWaitsForPods(cellId: string, cellName: string, sessionId: string, now = Date.now(), job: string | null = null): void {
  startAsked(cellId, cellName, sessionId, now, job);
}

/**
 * A cell's report, at each poll: which of its starts' pods wait, and for
 * what. A start not in it waits for nothing; only room is left out of
 * overdue, never a node or nowhere (AFK-7447).
 */
export function startPodWaits(cellId: string, waits: Map<string, "node" | "room" | "nowhere">, now = Date.now()): void {
  for (const [id, s] of state().starts) {
    if (s.cellId !== cellId) continue;
    const room = waits.get(id) === "room";
    s.nowhere = waits.get(id) === "nowhere";
    if (room && s.roomSince === null) s.roomSince = now;
    if (!room && s.roomSince !== null) {
      s.roomMs += now - s.roomSince;
      s.roomSince = null;
    }
  }
}

/** Its runner said hello: an overdue one leaves its mark on the cell first. It stays watched until its first turn. */
export function startHelloed(sessionId: string, now = Date.now()): void {
  const s = state().starts.get(sessionId);
  if (!s || s.helloAt !== null) return;
  if (waited(s, now) >= OVERDUE_MS) markBad(cellOf(s.cellId), now);
  s.roomSince = null;
  s.helloAt = now;
}

/** A start that ended without failing its cell: stopped by a person, or refused for a reason that isn't the cell's. */
export function startDropped(sessionId: string): void {
  state().starts.delete(sessionId);
}

/** A start failed, by the stage it failed at; `reason` is the cluster's own words where it gave some. */
export function startFailed(cellId: string, cellName: string, sessionId: string, kind: StartFailureKind, reason: string | null = null, now = Date.now()): void {
  const job = state().starts.get(sessionId)?.job ?? null;
  state().starts.delete(sessionId);
  const c = cellOf(cellId, cellName);
  c.failures.push({ at: now, kind, reason, job });
  c.failures = c.failures.filter((f) => now - f.at <= FAILURE_WINDOW_MS);
  markBad(c, now);
  log.warn("cell-start-watch", `a start in ${c.name} failed (${kind})${reason ? `: ${reason}` : ""}`);
}

/** A session in the cell reached its first turn. */
export function startFirstTurn(cellId: string, at = Date.now(), job: string | null = null): void {
  const c = cellOf(cellId);
  c.turns = [...c.turns, { at, job }].filter((t) => at - t.at <= WEIGH_WINDOW_MS);
  firstTurnIn(c, at);
}

function firstTurnIn(c: CellWatch, at: number): void {
  if (c.lastFirstTurnAt === null || at > c.lastFirstTurnAt) c.lastFirstTurnAt = at;
  if (c.turnAfterBad === null && (c.badAt === null || at > c.badAt)) c.turnAfterBad = at;
}

/**
 * A helloed start, watched to its first turn or its end before one, by its
 * runner's link: an end the hub asked for (`closed`) counts nothing, any
 * other is an `ended` failure of its cell.
 */
export async function watchFirstTurn(
  cellId: string,
  cellName: string,
  sessionId: string,
  link: { firstTurn: Promise<number>; over: Promise<{ closed: boolean }> },
): Promise<void> {
  // One step each, so a first turn settled before the end wins the race.
  const how = await Promise.race([link.firstTurn.then((at) => ({ at })), link.over.then((o) => o)]);
  if ("at" in how) {
    const job = state().starts.get(sessionId)?.job ?? null;
    state().starts.delete(sessionId);
    startFirstTurn(cellId, how.at, job);
  } else if (how.closed || state().starts.get(sessionId)?.helloAt == null) startDropped(sessionId);
  else startFailed(cellId, cellName, sessionId, "ended");
}

function overdueStarts(cellId: string, now: number): Start[] {
  return [...state().starts.values()].filter((s) => s.cellId === cellId && s.helloAt === null && waited(s, now) >= OVERDUE_MS);
}

/** Failures in the window that rolls with now, since the last lift. */
function recentFailures(c: CellWatch, now: number): Failure[] {
  return c.failures.filter((f) => now - f.at <= FAILURE_WINDOW_MS && (c.liftedAt === null || f.at > c.liftedAt));
}

/** First turns there in the window that rolls with now. */
function recentTurns(c: CellWatch, now: number): Turn[] {
  return c.turns.filter((t) => now - t.at <= WEIGH_WINDOW_MS && t.at <= now);
}

/**
 * Whether the cell's starts say it has stopped (AFK-9122): a start whose pod
 * no node there could take, overdue; in a quiet cell, Decided 4's figures;
 * in a busy one, failures and overdue starts that are two or more and
 * outnumber the first turns, across the cell or within one job.
 */
function stopped(c: CellWatch, overdue: Start[], now: number): boolean {
  if (overdue.some((s) => s.nowhere)) return true;
  if (recentTurns(c, now).length === 0) return overdue.length > 0 || recentFailures(c, now).length >= 2;
  return outnumberedIn(c, overdue, now) !== null;
}

/**
 * Where a busy cell's failed and overdue starts outnumber its first turns:
 * `cell` across it, else every job they do within, in the order Settings
 * draws jobs, else null.
 */
function outnumberedIn(c: CellWatch, overdue: Start[], now: number): "cell" | string[] | null {
  const turns = recentTurns(c, now);
  const bad = [...recentFailures(c, now).filter((f) => now - f.at <= WEIGH_WINDOW_MS).map((f) => f.job ?? null), ...overdue.map((s) => s.job)];
  if (outnumbered(bad.length, turns.length)) return "cell";
  const jobs = [...new Set(bad.filter((j): j is string => j !== null))]
    .filter((j) => outnumbered(bad.filter((b) => b === j).length, turns.filter((t) => t.job === j).length))
    .sort((a, b) => jobRank(a) - jobRank(b));
  return jobs.length > 0 ? jobs : null;
}

function jobRank(job: string): number {
  const i = (SESSION_JOBS as readonly string[]).indexOf(job);
  return i === -1 ? SESSION_JOBS.length : i;
}

function outnumbered(bad: number, good: number): boolean {
  return bad >= 2 && bad > good;
}

/** Take the cell's state now, raising or lifting its alert; true where that changed. */
function evaluate(cellId: string, c: CellWatch, now: number): boolean {
  const overdue = overdueStarts(cellId, now);
  if (overdue.length > 0) markBad(c, now);
  c.turns = recentTurns(c, now);
  if (c.upSince !== null) {
    if (overdue.length === 0 && c.turnAfterBad !== null && now - c.turnAfterBad >= QUIET_MS) {
      log.info("cell-start-watch", `${c.name} is starting sessions again`);
      c.upSince = null;
      c.liftedAt = now;
      return true;
    }
    return false;
  }
  if (!stopped(c, overdue, now)) return false;
  c.upSince = now;
  c.stoppedAt = c.lastFirstTurnAt ?? state().since;
  log.error("cell-start-watch", `${c.name} isn't starting sessions`);
  return true;
}

/** The clock's tick: every cell's state now, its name and how hard a person paused it, from the store. */
export function watchCellStarts(cells: { id: string; name: string; pause: PauseStrength | null }[], now = Date.now()): void {
  let changed = false;
  for (const cell of cells) {
    // A cell asked for nothing since this server started has nothing to read yet.
    if (!state().cells.has(cell.id) && ![...state().starts.values()].some((s) => s.cellId === cell.id)) continue;
    const w = cellOf(cell.id, cell.name);
    w.pause = cell.pause;
    if (evaluate(cell.id, w, now)) changed = true;
  }
  if (changed) nudge();
}

/** Whether the alert is up in a cell, and how many starts failed there in the last 30 minutes: what the health metrics send. */
export function cellStartReading(cellId: string, now = Date.now()): { failing: boolean; failures: number } {
  const c = state().cells.get(cellId);
  if (!c) return { failing: false, failures: 0 };
  return { failing: c.upSince !== null, failures: c.failures.filter((f) => now - f.at <= FAILURE_WINDOW_MS).length };
}

// ---------------------------------------------------------------------------
// Kept across a restart (AFK-4735): one outage, one item, one push.

/** The settings key each cell's watch is kept under. */
export const KEPT_KEY = "cell_start_watch.v1";

interface Kept {
  since: number;
  cells: Record<string, CellWatch>;
}

function kept(): { restored: boolean; written: string | null } {
  return (g.__afkCellStartKept ??= { restored: false, written: null });
}

/** What a restart keeps: when watching began and every cell's watch, never a start in flight. */
export function keptStartWatch(): string {
  const s = state();
  const value: Kept = { since: s.since, cells: Object.fromEntries(s.cells) };
  return JSON.stringify(value);
}

/**
 * A new leader takes up what the last one kept, before its first tick
 * evaluates anything. What its own starts reported before then (a failure,
 * a first turn) is folded in on top, as if it had happened after.
 */
export function restoreStartWatch(value: string | null): void {
  kept().restored = true;
  if (value === null) return;
  let stored: Kept;
  try {
    stored = JSON.parse(value) as Kept;
    if (typeof stored.since !== "number" || typeof stored.cells !== "object" || stored.cells === null) throw new Error("not a kept watch");
  } catch (e) {
    log.warn("cell-start-watch", `the kept watch couldn't be read, so it starts afresh: ${(e as Error).message}`);
    return;
  }
  kept().written = value;
  const s = state();
  const here = s.cells;
  s.since = Math.min(s.since, stored.since);
  // A watch kept before AFK-5154 holds `paused` as a boolean: read as no strength, which the next tick sets.
  s.cells = new Map(
    Object.entries(stored.cells).map(([id, kept]) => {
      const { paused: _paused, ...c } = kept as CellWatch & { paused?: boolean };
      return [id, { ...newCell(c.name), ...c }];
    }),
  );
  for (const [id, mine] of here) {
    const c = s.cells.get(id) ?? newCell(mine.name);
    c.name = mine.name;
    for (const f of mine.failures) {
      c.failures.push(f);
      markBad(c, f.at);
    }
    c.turns = [...c.turns, ...mine.turns];
    if (mine.badAt !== null) markBad(c, mine.badAt);
    if (mine.turnAfterBad !== null) firstTurnIn(c, mine.turnAfterBad);
    if (mine.lastFirstTurnAt !== null) firstTurnIn(c, mine.lastFirstTurnAt);
    s.cells.set(id, c);
  }
}

/** Whether this server has taken up the kept watch yet. */
export function startWatchRestored(): boolean {
  return kept().restored;
}

/** The kept watch as it stands, where it differs from what was last written: what the tick writes. */
export function startWatchToKeep(): string | null {
  const value = keptStartWatch();
  return value === kept().written ? null : value;
}

/** The tick wrote it. */
export function startWatchKept(value: string): void {
  kept().written = value;
}

// ---------------------------------------------------------------------------
// The words (the UX manager's terms on AFK-4336's plan, AFK-4384).

/** Each kind of failure, as the failed start's own line says it. */
const KIND_WORDS: Record<StartFailureKind, string> = {
  hello: "the runner didn't say hello within 20 minutes",
  admission: "no room came free for it within 6 hours",
  pod: "the cell couldn't make the session's pod",
  refused: "the cell refused the session's pod",
  disk: "the cloud refused the session's disk",
  ended: "the runner said hello but the session ended before a first turn",
};

const NUMBERS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
function count(n: number): string {
  return NUMBERS[n] ?? String(n);
}
function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A duration in words: "4 minutes", "2 hours", "1 hour 20 minutes". */
export function durationWords(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const h = `${hours} hour${hours === 1 ? "" : "s"}`;
  return rest === 0 ? h : `${h} ${rest} minute${rest === 1 ? "" : "s"}`;
}

/** The failures, said: "2 starts failed in the last 30 minutes", and how. */
function failureSentence(failures: Failure[]): string | null {
  if (failures.length === 0) return null;
  const n = failures.length;
  const head = `${capital(count(n))} start${n === 1 ? "" : "s"} failed there in the last 30 minutes`;
  const kinds = new Map<StartFailureKind, number>();
  for (const f of failures) kinds.set(f.kind, (kinds.get(f.kind) ?? 0) + 1);
  if (kinds.size === 1) {
    const [kind] = [...kinds.keys()];
    return n === 1 ? `${head}: ${KIND_WORDS[kind]}.` : `${head}: in each, ${KIND_WORDS[kind]}.`;
  }
  const parts = [...kinds].map(([kind, k]) => (k === 1 ? `in one, ${KIND_WORDS[kind]}` : `in ${count(k)}, ${KIND_WORDS[kind]}`));
  return `${head}: ${parts.slice(0, -1).join("; ")}; and ${parts.at(-1)}.`;
}

/** The starts overdue now, said, with the longest wait. */
function overdueSentence(overdue: Start[], now: number): string | null {
  if (overdue.length === 0) return null;
  const longest = durationWords(Math.max(...overdue.map((s) => waited(s, now))));
  return overdue.length === 1
    ? `One start there has waited ${longest} for the runner to say hello, not counting time the pod waited for room.`
    : `${capital(count(overdue.length))} starts there are waiting for their runners to say hello, the longest for ${longest}, not counting time their pods waited for room.`;
}

/**
 * A paused cell's pause, said as the Pause menu says it, and what still
 * starts there at that strength (AFK-5154): a revive is held only at `turn`
 * and `now` (`admission.ts`), a manager's scheduled run likewise
 * (`scheduledWakesHeld`), and nothing holds release Verifies, a manager an
 * event wakes or a session a person starts.
 */
function pauseSentence(c: CellWatch): string | null {
  if (c.pause === null) return null;
  if (c.pause === "todos") {
    return `${c.name} is paused after running todos finish: no new Do starts there, but Verifies, the managers, sessions people start and Dos coming back to their todos still start.`;
  }
  const opening = c.pause === "turn" ? `${c.name} is paused after the current turn` : `${c.name} is paused now`;
  return `${opening}: no Do starts or comes back there, and the managers' scheduled runs wait, but release Verifies, managers woken by an event and sessions people start still start.`;
}

/** A job as a start's line names it: Do, Verify, exploration, ops manager. */
function jobWords(job: string): string {
  const words: Record<string, string> = { do: "Do", explore: "exploration", verify: "Verify", architecture: "codebase pass", ux: "UX pass" };
  return words[job] ?? roleWords(job) ?? job;
}

/** Sessions of a job, said in the plural: Dos, Verifies, explorations, ops manager sessions. */
function jobsWords(job: string): string {
  const words: Record<string, string> = { do: "Dos", explore: "explorations", verify: "Verifies", architecture: "codebase passes", ux: "UX passes" };
  return words[job] ?? `${roleWords(job) ?? job} sessions`;
}

function roleWords(job: string): string | null {
  const label = (ROLE_LABEL as Record<string, string | undefined>)[job];
  return label ? label.toLowerCase().replace(/^ux /, "UX ") : null;
}

/** "a", "a and b", "a, b and c". */
function andList(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** What a cell's starts say now, which picks the alert's words: never what raised it, so they stay true until the lift (AFK-9122). */
type Reading =
  | { kind: "quiet" }
  | { kind: "cell"; turns: number }
  | { kind: "jobs"; turns: number; jobs: string[] }
  | { kind: "nowhere"; turns: number; nowhere: number }
  | { kind: "again"; turns: number };

function readingOf(c: CellWatch, overdue: Start[], now: number): Reading {
  const turns = recentTurns(c, now).length;
  if (turns === 0) return { kind: "quiet" };
  const where = outnumberedIn(c, overdue, now);
  if (where === "cell") return { kind: "cell", turns };
  if (where !== null) return { kind: "jobs", turns, jobs: where };
  const nowhere = overdue.filter((s) => s.nowhere).length;
  if (nowhere > 0) return { kind: "nowhere", turns, nowhere };
  return { kind: "again", turns };
}

/** "Two sessions there reached their first turn in the last 15 minutes" */
function turnsHead(turns: number): string {
  return turns === 1 ? "One session there reached a first turn in the last 15 minutes" : `${capital(count(turns))} sessions there reached their first turn in the last 15 minutes`;
}

/** The title and subject, and the lines in place of a quiet cell's two, in a busy cell (the UX manager's words, AFK-9127). */
function busyWords(name: string, r: Exclude<Reading, { kind: "quiet" }>): { title: string; subject: string; lines: string[] } {
  const head = turnsHead(r.turns);
  if (r.kind === "cell") {
    return {
      title: `${name} is failing most session starts`,
      subject: `${name} failing most session starts`,
      lines: [`${head}, but more starts there failed or are overdue than that.`, `So any session in ${name}, the ops manager included, might not start or be woken. The board still serves.`],
    };
  }
  if (r.kind === "jobs") {
    const job = andList(r.jobs.map(jobWords));
    return {
      title: `${name} is failing most ${job} starts`,
      subject: `${name} failing most ${job} starts`,
      lines: [`${head}, but most ${job} starts there failed or are overdue.`, `Other sessions in ${name} still start, but ${andList(r.jobs.map(jobsWords))} there might not. The board still serves.`],
    };
  }
  if (r.kind === "nowhere") {
    const one = r.nowhere === 1;
    const what = one ? "a session" : `${count(r.nowhere)} sessions`;
    return {
      title: `${name} can't start ${what} on any node`,
      subject: `${name} can't start ${what} on any node`,
      lines: one
        ? [`${head}, but one session's pod fits no node there, however much room comes free.`, `Other sessions in ${name} still start, but that one won't until its pod or the nodes there change. The board still serves.`]
        : [`${head}, but the pods of ${count(r.nowhere)} sessions fit no node there, however much room comes free.`, `Other sessions in ${name} still start, but those won't until their pods or the nodes there change. The board still serves.`],
    };
  }
  return { title: `${name} is starting sessions again`, subject: `${name} starting sessions again`, lines: [`${head}.`] };
}

/** The figure the snippet leads with: failures first, then overdue starts. */
function snippetOf(failures: Failure[], overdue: Start[], now: number): string {
  if (failures.length > 0) {
    const n = failures.length;
    return `${capital(count(n))} start${n === 1 ? "" : "s"} failed in the last 30 minutes.`;
  }
  if (overdue.length > 0) {
    const longest = durationWords(Math.max(...overdue.map((s) => waited(s, now))));
    return overdue.length === 1 ? `A start has waited ${longest} for the runner.` : `${capital(count(overdue.length))} starts are waiting for their runners, the longest ${longest}.`;
  }
  return "Starts there aren't reaching their first turn.";
}

/** The Inbox's alert for each cell not starting sessions, in the order they went up. */
export function cellStartAlerts(now = Date.now()): InboxItem[] {
  const out: { since: number; item: InboxItem }[] = [];
  for (const [cellId, c] of state().cells) {
    if (c.upSince === null) continue;
    const failures = c.failures.filter((f) => now - f.at <= FAILURE_WINDOW_MS);
    const overdue = overdueStarts(cellId, now);
    const stopped = c.stoppedAt ?? state().since;
    const reason = [...failures].reverse().find((f) => f.reason)?.reason ?? null;
    const noTurn = c.lastFirstTurnAt === null
      ? `No session there has reached its first turn since afk's server started watching, ${durationWords(now - state().since)} ago.`
      : `No session there has reached its first turn for ${durationWords(now - c.lastFirstTurnAt)}.`;
    // Only a cell where no start reached its first turn in the window is one where none can start (AFK-9122).
    const reading = readingOf(c, overdue, now);
    const words = reading.kind === "quiet"
      ? {
          title: `${c.name} isn't starting sessions`,
          subject: `${c.name} not starting sessions`,
          lines: [noTurn, `Until a start there succeeds, no session in ${c.name} can start or be woken, the ops manager included. The board still serves.`],
        }
      : busyWords(c.name, reading);
    const again = reading.kind === "again";
    const body = [
      ...[failureSentence(failures), overdueSentence(overdue, now), pauseSentence(c)].filter((s): s is string => s !== null),
      ...words.lines,
      ...(reason ? ["The last failure's reason, as the cluster gave it:", reason] : []),
      // The laptop kit (AFK-4412), deploy/breakglass/, worded by the UX manager (AFK-4985).
      "To find out what is wrong and fix it yourself, use the laptop kit, which runs on your own laptop, outside afk.",
      ...(again ? [] : [`This leaves the Inbox once a session there reaches a first turn and none fails for 10 minutes.`]),
    ];
    out.push({
      since: c.upSince,
      item: {
        key: `alert:cell-start:${cellId}`,
        kind: "alert",
        ref: null,
        title: words.title,
        product: null,
        client: null,
        from: { lead: "afk", trail: null },
        subject: words.subject,
        snippet: again && failures.length === 0 && overdue.length === 0 ? words.lines[0] : snippetOf(failures, overdue, now),
        count: 1,
        at: new Date(stopped).toISOString(),
        due: null,
        unblocks: [],
        behind: 0,
        unread: false,
        settled: null,
        alert: { id: `cell-start:${cellId}`, body },
      },
    });
  }
  return out.sort((a, b) => a.since - b.since).map((o) => o.item);
}

/** The watch's clock, on the hub's leader, where sessions start. */
export const cellStartWatchClock: ClockSpec = {
  name: "Cell start watch",
  everyMs: START_WATCH_MS,
  on: "hub",
  enabled: () => !process.env.VITEST,
  tick: async (now) => {
    const { listCells } = await import("../store/bound/cells");
const { getSetting, setSettingQuietly } = await import("../store/bound/settings");
    if (!startWatchRestored()) restoreStartWatch(await getSetting(KEPT_KEY));
    const cells = (await listCells()).filter((c) => !c.forgottenAt);
    watchCellStarts(cells.map((c) => ({ id: c.id, name: c.name, pause: c.pause?.strength ?? null })), now.getTime());
    const value = startWatchToKeep();
    if (value !== null) {
      await setSettingQuietly(KEPT_KEY, value);
      startWatchKept(value);
    }
  },
};
