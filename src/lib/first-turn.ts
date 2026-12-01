import type { SessionEvent } from "./domain/chrome-status";
import { startErrorWords } from "./start-error";
import { lastSessionEnd, listStartEvents } from "./store/bound/sessions";

/**
 * Whether a session reached its first turn, read off its events (AFK-1349,
 * AFK-5298): the one reading of a start that failed, for whatever put work
 * in front of a session to put it back or say so. An in-process failure is
 * also heard through `ifStartFails`; this is what a sweep or a restart's boot
 * reads, since those closures die with the server that registered them.
 */

/**
 * Why a session never heard what was sent it after `since`, or null where it
 * came up or may yet: the first `init` after `since` means a turn began.
 * Before one, a `result` with an error and no turns (a resume handle the CLI
 * no longer has, as every revive of the Delivery lead's first sweep on afk
 * met on 18 Oct 2026), an `error` before the CLI said anything, or the
 * session ending, is a start that failed.
 */
export function startFailure(events: readonly SessionEvent[]): string | null {
  return startFailed(events)?.why ?? null;
}

/** `startFailure`, with when the event that says so was written. */
function startFailed(events: readonly SessionEvent[]): { why: string; at: string; noWait?: true } | null {
  const failed = (e: SessionEvent, why: string, noWait = false) => ({ why, at: e.createdAt, ...(noWait ? { noWait: true as const } : {}) });
  let spoke = false;
  for (const e of events) {
    const p = (e.payload ?? {}) as { type?: string; subtype?: string; is_error?: boolean; num_turns?: number; errors?: string[]; message?: string; status?: string; noWait?: boolean };
    if (e.type === "sdk") {
      if (p.type === "system" && p.subtype === "init") return null;
      if (p.type === "result" && p.is_error && p.num_turns === 0) return failed(e, p.errors?.[0] ?? "its first turn failed before it began");
      spoke = true;
    } else if (e.type === "error" && !spoke) {
      return failed(e, p.message ?? "its start failed", p.noWait === true);
    } else if (e.type === "status" && (p.status === "ended" || p.status === "error")) {
      return failed(e, "it ended before its first turn");
    }
  }
  return null;
}

/**
 * A start that failed where no wait stood (AFK-9300): its cell's last report
 * showed its pod waiting for neither room nor a node, so its words are whole
 * and no waiting line follows them. `failStart` records it as `noWait` on its
 * `error` event; an event without the field reads as before.
 */
export class NoWaitStood extends Error {
  readonly noWait = true;
}

/** A start that never reached its first turn: why, and the cell's last waiting line before it failed, where it logged one and a wait still stood. */
export interface MissedStart {
  why: string;
  /** When the event that says it failed was written. */
  at: string;
  waiting: string | null;
}

/** The cell's last waiting line before the failure `startFailure` reads, or null. */
function lastWaiting(events: readonly SessionEvent[]): string | null {
  let line: string | null = null;
  for (const e of events) {
    if (e.type === "sdk") return line;
    if (e.type === "cell_waiting") line = (e.payload as { line?: string } | null)?.line ?? line;
    else if (e.type === "error" || (e.type === "status" && ["ended", "error"].includes((e.payload as { status?: string } | null)?.status ?? ""))) return line;
  }
  return line;
}

/**
 * Whether this session's start since `since` (its whole life where absent)
 * failed before its first turn, and why: null where it came up or may yet,
 * and where a person ended it first, since a stop is a person's decision and
 * never a failed start for the platform to undo.
 */
export async function firstTurnMissed(
  sessionId: string,
  since = "1970-01-01T00:00:00.000Z",
  reads: FirstTurnReads = { listStartEvents, lastSessionEnd },
): Promise<MissedStart | null> {
  const events = await reads.listStartEvents(sessionId, since);
  const failed = startFailed(events);
  if (failed === null) return null;
  const end = await reads.lastSessionEnd(sessionId);
  if (end && end.by === "you" && end.at > since) return null;
  return { why: failed.why, at: failed.at, waiting: failed.noWait ? null : lastWaiting(events) };
}

/** What `firstTurnMissed` reads: the store's, or a sweep's world. */
export interface FirstTurnReads {
  listStartEvents: typeof listStartEvents;
  lastSessionEnd: typeof lastSessionEnd;
}

/**
 * A missed start in words as afk may say it outside the session: "its
 * runner … did not say hello within 20 min, while waiting for a node in
 * Acme's cell", its error cut and redacted (`startErrorWords`, AFK-12302).
 */
export async function missedWords(m: Pick<MissedStart, "why" | "waiting">): Promise<string> {
  return missedWordsWhole({ ...m, why: await startErrorWords(m.why) });
}

/** A missed start in words with its error whole, for the session's own events alone (`start-again.ts`). */
export function missedWordsWhole(m: Pick<MissedStart, "why" | "waiting">): string {
  return m.waiting ? `${m.why}, while ${m.waiting}` : m.why;
}

/** A missed start in words, read off the store, or null where this session's start since `since` came up or may yet. */
export async function missedStartWords(sessionId: string, since?: string): Promise<string | null> {
  const missed = await firstTurnMissed(sessionId, since);
  return missed ? await missedWords(missed) : null;
}

/**
 * A failed start's words, for an `ifStartFails` undo that heard `why`: with
 * the cell's last waiting line where its events have one.
 */
export async function failedStartWords(sessionId: string, why: string): Promise<string> {
  const missed = await firstTurnMissed(sessionId).catch(() => null);
  return await missedWords(missed ?? { why, waiting: null });
}

/** A round's lapse note where its session never reached its first turn (AFK-5298), never "ended without recording a verdict". */
export function unstartedNote(why: string): string {
  return `its session never started (${why})`;
}
