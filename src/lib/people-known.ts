import type { SessionEvent } from "./domain/chrome-status";
import type { Actor } from "./domain/jobs";

/**
 * Who a session's agent has been told of (AFK-1038), read from its
 * `people_known` and `people_told` events.
 *
 * On a hub a session's briefing names who was here when its conversation
 * began, and every message names its speaker. Anyone else who opens the
 * session is noted the first time, as `people_known` with `how: "reading"`,
 * and the next turn the session takes, whatever starts it, carries a line
 * saying they are reading (AFK-1022's answer on AFK-1038): never a wake of
 * its own. `people_told` marks how far those lines have been said.
 */

export type KnownHow = "briefing" | "spoke" | "reading";

interface KnownPayload {
  people?: Actor[];
  how?: KnownHow;
}

/** Every person the session's agent has been told of, by id. */
export function knownIds(events: readonly SessionEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const e of events) {
    if (e.type !== "people_known") continue;
    for (const p of (e.payload as KnownPayload).people ?? []) ids.add(p.id);
  }
  return ids;
}

/** The readers noted since the last turn that told of them, oldest first, and the seq they run to. */
export function owedReaders(events: readonly SessionEvent[]): { readers: Actor[]; upTo: number } {
  let toldTo = 0;
  for (const e of events) {
    if (e.type === "people_told") toldTo = Math.max(toldTo, Number((e.payload as { upTo?: number }).upTo) || 0);
  }
  const readers: Actor[] = [];
  let upTo = toldTo;
  for (const e of events) {
    if (e.type !== "people_known" || e.seq <= toldTo) continue;
    const payload = e.payload as KnownPayload;
    if (payload.how !== "reading") continue;
    for (const p of payload.people ?? []) if (!readers.some((r) => r.id === p.id)) readers.push(p);
    upTo = Math.max(upTo, e.seq);
  }
  return { readers, upTo };
}

/** A `owner_changed` event's payload (AFK-1040): who owns the work now, and how. */
export interface OwnerChangedPayload {
  owner: Actor | null;
  how: "reassigned" | "answered";
  by?: Actor;
}

/**
 * The newest change of owner since the last turn that told of one
 * (AFK-1040), or null: a reassignment reaches the session as a platform line
 * on its next turn, read from the same events, under the same `people_told`.
 */
export function owedOwner(events: readonly SessionEvent[]): { change: OwnerChangedPayload; upTo: number } | null {
  let toldTo = 0;
  for (const e of events) {
    if (e.type === "people_told") toldTo = Math.max(toldTo, Number((e.payload as { upTo?: number }).upTo) || 0);
  }
  let owed: { change: OwnerChangedPayload; upTo: number } | null = null;
  for (const e of events) {
    if (e.type === "owner_changed" && e.seq > toldTo) owed = { change: e.payload as OwnerChangedPayload, upTo: e.seq };
  }
  return owed;
}
