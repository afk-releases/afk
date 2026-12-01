import type { SessionEvent } from "./domain/chrome-status";
import type { Actor } from "./domain/jobs";
import { liveSessions } from "./live-sessions";
import type { OwnerChange } from "./owners-types";
import { appendSessionEvent } from "./store/bound/sessions";

/**
 * Write an event on a session's log (AFK-5226, moved from the manager):
 * through the live session where it is live here, so its viewers are sent
 * it (AFK-726), and straight to the store where it is not, where a viewer's
 * next connect reads it.
 */
export async function appendEvent(sessionId: string, type: string, payload: unknown): Promise<SessionEvent> {
  const live = liveSessions.get(sessionId);
  return live ? await live.record(type, payload) : await appendSessionEvent(sessionId, type, payload);
}

/**
 * A session's work changed owner (AFK-1040): recorded on it, so its
 * transcript says so and its agent is told on its next turn, and the live
 * session waits on the new owner from now on.
 */
export async function noteOwner(sessionId: string, owner: Actor | null, change: OwnerChange): Promise<void> {
  const live = liveSessions.get(sessionId);
  if (live) live.ownerId = owner?.id ?? null;
  const payload = { owner: owner ? { id: owner.id, name: owner.name } : null, how: change.how, ...(change.how === "reassigned" && change.by ? { by: { id: change.by.id, name: change.by.name } } : {}) };
  if (live) await live.noteOwnerChange(payload);
  else await appendSessionEvent(sessionId, "owner_changed", payload);
}
