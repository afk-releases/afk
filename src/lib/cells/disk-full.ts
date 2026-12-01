/**
 * A cell session whose own disk fills (AFK-9717). Its /tmp is a subPath of
 * the disk (`SESSION_TMP` in `cell-agent/templates.mts`), so nothing evicts
 * its pod as the 4Gi emptyDir did: past the disk every write in the session
 * fails with ENOSPC, the CLI's transcript among them. Its runner reports the
 * disk once a minute (`readPodDisk`), and here the hub keeps each session's
 * filling, in memory as `pressure.ts` keeps its stalls, with its last event
 * in the store so a restart picks it up:
 *
 * - past the tell share (`DISK_TELL_FREE_SHARE`) the session is told once,
 *   what each of its disk's directories holds named where the runner's walk
 *   read it, and a `disk_filling` event carries the told stamp (rule 2.17);
 * - past the full share (`DISK_FULL_FREE_SHARE`) it is moved where emptying
 *   /tmp takes it back above the tell share, since a new pod empties /tmp and
 *   nothing else, and revived on the same conversation, as the 15 sessions
 *   evicted past the old /tmp were; otherwise it is told again, naming what
 *   holds the disk, and left where it is, since a move there frees nothing
 *   and costs the running command (rule 2.47);
 * - a filling ends only after {@link DISK_EASE_MS} of readings above the tell
 *   share, so a disk at the line is told once, not at each crossing, and it
 *   moves at most once a filling.
 *
 * A disk that fills between two reports leaves the session to end in error,
 * or its runner silent: {@link diskFullAtEnd} reads its last report, so the
 * session is revived where a new pod frees room and otherwise ended in words
 * that name what holds the disk. The words a person reads of it are in
 * `disk-words.ts`.
 */
import { appendSessionEvent, lastDiskEvent } from "../store/bound/sessions";
import { liveSessions } from "../live-sessions";
import { log } from "../log";
import { BAND_RANK, DISK_TELL_FREE_SHARE, diskBand, freeShare, type DiskPart, type PodDisk } from "../pod-disk";
import { withStamp } from "../told-stamp";
import { diskFillingMessage, diskFullMessage } from "../wakes";
import type { PlatformText } from "../platform-text";
import { diskMoveWords, fillingLine, holdsWords, stateWords } from "./disk-words";
import { moveDiskFull } from "./sessions";

/** The event a session's disk filling is told under, one of `TOLD_EVENTS`. */
export const DISK_FILLING_EVENT = "disk_filling";
/** The event that ends a filling, so a restart reads its disk as no longer filling. */
export const DISK_EASED_EVENT = "disk_eased";

/**
 * How long a disk's readings stay above the tell share before its filling
 * ends (AFK-9717): ten reports, ten times the report's rhythm (`REPORT_MS`),
 * so a disk that sits at the line is told once a filling, not at each crossing.
 */
export const DISK_EASE_MS = 10 * 60_000;

/**
 * How old a session's last report may be to say how full its disk was as it
 * ended: three reports, as `PRESSURE_GAP_MS` reads a lost runner's stall.
 */
export const DISK_GAP_MS = 3 * 60_000;

/** A session's disk filling: how far it has gone, since when, whether it has moved, and what held it at its last crossing. */
export interface Filling {
  level: "filling" | "full";
  since: number;
  moved: boolean;
  parts: Record<string, DiskPart> | null;
  /** The first of an unbroken run of readings above the tell share, or null. */
  okSince: number | null;
}

/** What a reading asks the hub to do. */
export type DiskAct = { kind: "tell"; level: "filling" | "full" } | { kind: "move" } | { kind: "eased" } | null;

/**
 * Whether emptying /tmp takes a disk back above the tell share, in bytes and
 * in inodes alike: the one case a new pod frees room. Unknown, as where the
 * walk ran out of time, is no.
 */
export function tmpFrees(disk: PodDisk, parts: Record<string, DiskPart> | null): boolean {
  const tmp = parts?.tmp;
  if (!tmp) return false;
  return freeShare({ ...disk, freeBytes: disk.freeBytes + tmp.bytes, freeFiles: disk.freeFiles + tmp.files }) >= DISK_TELL_FREE_SHARE;
}

/** One reading, against the filling before it: the filling after it, and what to do. Pure. */
export function decideDisk(prior: Filling | null, disk: PodDisk, at: number): { next: Filling | null; act: DiskAct } {
  const band = diskBand(disk);
  if (band === "ok") {
    if (!prior) return { next: null, act: null };
    const okSince = prior.okSince ?? at;
    if (at - okSince >= DISK_EASE_MS) return { next: null, act: { kind: "eased" } };
    return { next: { ...prior, okSince }, act: null };
  }
  if (prior && BAND_RANK[band] <= BAND_RANK[prior.level]) return { next: { ...prior, okSince: null }, act: null };
  const parts = disk.parts ?? prior?.parts ?? null;
  const since = prior?.since ?? at;
  if (band === "filling") return { next: { level: "filling", since, moved: false, parts, okSince: null }, act: { kind: "tell", level: "filling" } };
  if (!prior?.moved && tmpFrees(disk, disk.parts ?? null)) return { next: { level: "full", since, moved: true, parts, okSince: null }, act: { kind: "move" } };
  return { next: { level: "full", since, moved: prior?.moved ?? false, parts, okSince: null }, act: { kind: "tell", level: "full" } };
}

/** The world the hub acts on a reading through: replaced in tests. */
export interface DiskWorld {
  lastDiskEvent: typeof lastDiskEvent;
  /** Record an event in a session, through its own chain where it is live. */
  record: (sessionId: string, type: string, payload: unknown) => Promise<void>;
  /** Tell a live session, with the event its words are recorded under; false where it isn't live to hear them. */
  tell: (sessionId: string, message: PlatformText, event: { type: string; payload: unknown }) => Promise<boolean>;
  move: (sessionId: string, words: string) => Promise<boolean>;
}

const platformWorld: DiskWorld = {
  lastDiskEvent,
  async record(sessionId, type, payload) {
    const live = liveSessions.get(sessionId);
    if (live) await live.record(type, payload);
    else await appendSessionEvent(sessionId, type, payload);
  },
  async tell(sessionId, message, event) {
    const live = liveSessions.get(sessionId);
    if (!live) return false;
    try {
      await live.sendPlatformMessage(message, event);
      return true;
    } catch {
      return false;
    }
  },
  move: (sessionId, words) => moveDiskFull(sessionId, words),
};

interface Seen {
  at: number;
  disk: PodDisk;
}

const g = globalThis as unknown as { __afkDiskFillings?: Map<string, Filling>; __afkDiskSeen?: Map<string, Seen>; __afkDiskRead?: Map<string, string> };
const fillings = (g.__afkDiskFillings ??= new Map());
/** Each session's last reading, which {@link diskFullAtEnd} reads. */
const seen = (g.__afkDiskSeen ??= new Map());
/**
 * The runner life whose first report read each session's stored filling
 * back: once a life, so a restart, a revive into a new pod and the
 * lost-tells sweep's put-back (`easeDiskFilling`) are each read from the store.
 */
const readBack = (g.__afkDiskRead ??= new Map());

/** A stored `disk_filling` as the filling it was, or null where the newest disk event ended it. */
function fillingOf(row: Awaited<ReturnType<typeof lastDiskEvent>>): Filling | null {
  if (!row || row.type !== DISK_FILLING_EVENT) return null;
  const p = row.payload as { level?: unknown; since?: unknown; moved?: unknown; parts?: unknown };
  const level = p.level === "full" ? "full" : "filling";
  const since = typeof p.since === "string" ? Date.parse(p.since) : Date.parse(row.at);
  return { level, since: Number.isNaN(since) ? Date.parse(row.at) : since, moved: p.moved === true, parts: (p.parts as Filling["parts"]) ?? null, okSince: null };
}

/** The filling a session's event records, with its told stamp and its transcript line. */
function fillingEvent(sessionId: string, f: Filling, disk: PodDisk, did: "told" | "moved"): { type: string; payload: unknown } {
  const since = new Date(f.since).toISOString();
  return withStamp(DISK_FILLING_EVENT, { line: fillingLine(f.level, disk, holdsWords(f.parts), did), level: f.level, since, moved: f.moved, sizeBytes: disk.sizeBytes, freeBytes: disk.freeBytes, files: disk.files, freeFiles: disk.freeFiles, ...(f.parts ? { parts: f.parts } : {}) }, { kind: "disk", session: sessionId, since, level: f.level });
}

/**
 * A runner's reading of its session's disk, as its report carries it: the
 * filling kept, and the session told, moved or its filling ended. Where a
 * tell finds no live session to hear it, nothing is kept, so the next
 * reading tells it. `run` is the runner life the report came from.
 */
export async function noteDisk(sessionId: string, run: string, disk: PodDisk, at = Date.now(), world: DiskWorld = platformWorld): Promise<DiskAct> {
  seen.set(sessionId, { at, disk });
  // A runner's readings are dropped once it has stopped reporting, so the maps hold only live sessions.
  for (const [id, s] of seen) {
    if (id === sessionId || at - s.at <= DISK_GAP_MS + DISK_EASE_MS) continue;
    seen.delete(id);
    fillings.delete(id);
    readBack.delete(id);
  }
  if (readBack.get(sessionId) !== run) {
    const stored = fillingOf(await world.lastDiskEvent(sessionId));
    readBack.set(sessionId, run);
    if (stored) fillings.set(sessionId, stored);
    else fillings.delete(sessionId);
  }
  const prior = fillings.get(sessionId) ?? null;
  const { next, act } = decideDisk(prior, disk, at);
  if (!act) {
    if (next) fillings.set(sessionId, next);
    else fillings.delete(sessionId);
    return null;
  }
  if (act.kind === "eased") {
    fillings.delete(sessionId);
    await world.record(sessionId, DISK_EASED_EVENT, { at: new Date(at).toISOString() });
    return act;
  }
  let filling = next!;
  let doing: DiskAct = act;
  const holds = holdsWords(filling.parts);
  if (doing.kind === "move") {
    const words = diskMoveWords(holds);
    if (await world.move(sessionId, words)) {
      const event = fillingEvent(sessionId, filling, disk, "moved");
      fillings.set(sessionId, filling);
      await world.record(sessionId, event.type, event.payload);
      log.warn("cells", `session ${sessionId} is moved: its own disk filled, ${words}`);
      return doing;
    }
    // A cell that has not reported to this hub moves nothing (`moveDiskFull`): told instead, as where a move would free nothing.
    filling = { ...filling, moved: false };
    doing = { kind: "tell", level: "full" };
  }
  const message = doing.level === "filling" ? diskFillingMessage(stateWords(disk), holds) : diskFullMessage(stateWords(disk), holds);
  if (!(await world.tell(sessionId, message, fillingEvent(sessionId, filling, disk, "told")))) return null;
  fillings.set(sessionId, filling);
  return doing;
}

/**
 * Whether a session that ended in error, or whose runner went silent, at
 * `endedAt` went with its disk full (AFK-9717): its last report, recent,
 * past the full share. `frees` where a new pod's empty /tmp frees enough and
 * no move has been made this filling, `holds` what held it in words, `moved`
 * where this filling has moved it already. Forgets
 * the reading, so one end reads it once.
 */
export function diskFullAtEnd(sessionId: string, endedAt: number): { frees: boolean; holds: string | null; moved: boolean } | null {
  const last = seen.get(sessionId);
  if (!last || endedAt - last.at > DISK_GAP_MS || diskBand(last.disk) !== "full") return null;
  seen.delete(sessionId);
  const filling = fillings.get(sessionId) ?? null;
  const parts = last.disk.parts ?? filling?.parts ?? null;
  const moved = filling?.moved ?? false;
  return { frees: !moved && tmpFrees(last.disk, parts), holds: holdsWords(parts), moved };
}

/** Forget every session's disk: for tests. */
export function forgetDisks(): void {
  fillings.clear();
  seen.clear();
  readBack.clear();
}

/** Log a failure to act on a reading, which loses only that reading. */
export function diskNoteFailed(sessionId: string, e: unknown): void {
  log.warn("cells", `session ${sessionId}'s disk reading could not be acted on: ${e instanceof Error ? e.message : String(e)}`);
}
