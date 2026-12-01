import { EventEmitter } from "node:events";
import { ownerOfSessionWork } from "./store/bound/sessions";
import { isLiveStatus, type SessionRest, type SessionStatus } from "./domain/sessions";
import type { LiveSessionFace, SessionIdentity } from "./live-session-face";
import { log } from "./log";
import { setLiveFingerprint } from "./read-memo";
import { noteLive } from "./store/reads";

/**
 * The sessions live in this process, as the manager starts, revives and
 * adopts them (AFK-5219, SM2 of AFK-5132's plan): below the manager, so
 * whatever looks a live session up, lists them or follows one reads them
 * here rather than through `session-manager.ts`. Next bundles this module
 * once per bundle, so the map and its arrivals stay on `globalThis`
 * (AFK-800, AFK-804), and it imports nothing that reaches the manager.
 */

const g = globalThis as unknown as {
  __harnessLiveSessions?: Map<string, LiveSessionFace>;
  __harnessLiveArrivals?: EventEmitter;
};

/** How long an ended session stays in the live map: see `forgetEnded`. */
export const FORGET_ENDED_MS = 60_000;

/**
 * The live map, telling a memoised read that it was read (AFK-729, ADR
 * 0062). Every way of reading it marks the computation, so a route reaching
 * a live session by any path has the map's fingerprint in its vector.
 * Writes mark nothing.
 */
class LiveMap extends Map<string, LiveSessionFace> {
  override get(id: string) {
    noteLive();
    return super.get(id);
  }
  override has(id: string) {
    noteLive();
    return super.has(id);
  }
  override get size() {
    noteLive();
    return super.size;
  }
  override values() {
    noteLive();
    return super.values();
  }
  override keys() {
    noteLive();
    return super.keys();
  }
  override entries() {
    noteLive();
    return super.entries();
  }
  override [Symbol.iterator]() {
    noteLive();
    return super.entries();
  }
  override forEach(fn: (value: LiveSessionFace, key: string, map: Map<string, LiveSessionFace>) => void, self?: unknown) {
    noteLive();
    super.forEach(fn, self);
  }
}

/**
 * What a board reads of the live map, as one string: each session's id,
 * status, rest, whether a route woke it and whose turn it is. A memoised
 * read that read the map stands while this has not moved. Read through
 * `Map.prototype`, so taking it marks nothing.
 */
function liveFingerprint(): string {
  const map = g.__harnessLiveSessions;
  if (!map) return "";
  const rows: unknown[] = [];
  for (const s of Map.prototype.values.call(map) as IterableIterator<LiveSessionFace>) {
    rows.push([s.id, s.status, s.rest, s.wokenByRoute, s.userTurn]);
  }
  return JSON.stringify(rows);
}
setLiveFingerprint(liveFingerprint);

export class LiveSessions {
  readonly live = (g.__harnessLiveSessions ??= new LiveMap());

  /**
   * Who hears of a new process for a session id (AFK-758), keyed by that id.
   * Beside the map on `globalThis` for the same reason: a stream opened
   * before an HMR has to hear of a process the next module's manager makes.
   */
  private arrivals = (g.__harnessLiveArrivals ??= new EventEmitter().setMaxListeners(0));

  /**
   * The one way a process becomes a session's live one — start, revive and
   * adopt all come here — so whoever holds the session's stream open hears
   * that a new process now carries it, and follows (AFK-758).
   */
  set(session: LiveSessionFace): void {
    this.live.set(session.id, session);
    this.arrivals.emit(session.id, session);
    // Whose its work is (AFK-1040), so a card waits on the right person.
    void ownerOfSessionWork(session.id)
      .then((owner) => void (session.ownerId = owner?.id ?? null))
      .catch((e) => log.error("session-manager", `could not read who owns ${session.id}`, e));
  }

  /**
   * Hear of each new process this session id gets from here on, until the
   * returned unsubscribe. A revive, an adoption after an install, a fresh
   * start: the transcript stream follows each one rather than staying
   * bound to the process it found at connect (AFK-758).
   */
  onLive(sessionId: string, listener: (session: LiveSessionFace) => void): () => void {
    this.arrivals.on(sessionId, listener);
    return () => void this.arrivals.off(sessionId, listener);
  }

  get(id: string): LiveSessionFace | undefined {
    return this.live.get(id);
  }

  /** This instance's sessions on a todo or other attachment still starting, their runners not yet up (AFK-7395). */
  async startingOn(attachId: string): Promise<LiveSessionFace[]> {
    const starting = [...this.live.values()].filter((s) => s.status === "starting");
    const on = await Promise.all(starting.map(async (s) => (await s.identity().catch(() => null))?.attachId === attachId));
    return starting.filter((_, i) => on[i]);
  }

  /**
   * An ended session leaves the map a little after it ends (AFK-723). The
   * map kept every session this process had ever run, so everything that
   * walks it grew with uptime. The grace lets what reads the map on the way
   * out — the end's own aftermath, a viewer reconnecting — still find it;
   * after it, the session reads as one a restart left, which every caller
   * handles. A revive in the meantime put a new session in its place, and
   * that one stays.
   */
  forgetEnded(session: LiveSessionFace): void {
    const timer = setTimeout(() => {
      if (this.live.get(session.id) === session && !isLiveStatus(session.status)) this.live.delete(session.id);
    }, FORGET_ENDED_MS);
    timer.unref?.();
  }

  /**
   * The sessions this instance actually owns, newest first.
   *
   * The map is the only honest answer to "what is running": rows go
   * `running -> idle` at the end of every turn and only reach `ended` when the
   * CLI stream closes, so the table accumulates sessions that look alive long
   * after the server that pumped them died. What is in the map is what this
   * process can stream, interrupt and answer — nothing else can be, and per
   * TODO-19 that is deliberately per-instance. An ended session is in it
   * only for `FORGET_ENDED_MS` after it ends (`forgetEnded`, AFK-723).
   */
  listLive(): {
    id: string;
    status: SessionStatus;
    /** When `status` last changed (AFK-791), ISO. */
    statusSince: string;
    rest: SessionRest | null;
    wokenByRoute: boolean;
    userTurn: boolean;
    /** afk is asking it first, so its asking is not yet the Inbox's (AFK-803). */
    asksFirst: boolean;
    known: SessionIdentity | null;
  }[] {
    return [...this.live.values()]
      .map((s) => ({
        id: s.id,
        status: s.status,
        statusSince: new Date(s.statusSince).toISOString(),
        rest: s.rest,
        wokenByRoute: s.wokenByRoute,
        userTurn: s.userTurn,
        asksFirst: s.asksFirst,
        known: s.known,
      }))
      .reverse();
  }
}

/** The live sessions of this process: the one registry every bundle's copy shares. */
export const liveSessions = new LiveSessions();
