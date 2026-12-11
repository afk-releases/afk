import type { SessionEvent } from "./domain/chrome-status";
import type { Actor } from "./domain/jobs";
import { isLiveStatus } from "./domain/sessions";
import { liveSessions } from "./live-sessions";
import type { OwnerChange } from "./owners-types";
import { appendSessionEvent } from "./store/bound/sessions";
import { tellStored } from "./stored-events";

/**
 * Write an event on a session's log (AFK-5226, moved from the manager):
 * through the live session where it is live here, so its viewers are sent
 * it (AFK-726), and straight to the store where it is not, where its open
 * streams hear it (AFK-13835) and a viewer's next connect reads it.
 */
export async function appendEvent(sessionId: string, type: string, payload: unknown): Promise<SessionEvent> {
  const live = liveSessions.get(sessionId);
  return live ? await live.record(type, payload) : await stored(sessionId, type, payload);
}

/** An event written to the store alone, and told to the session's open streams. */
async function stored(sessionId: string, type: string, payload: unknown): Promise<SessionEvent> {
  const event = await appendSessionEvent(sessionId, type, payload);
  tellStored(event);
  return event;
}

/**
 * A session's work changed owner (AFK-1040): recorded on it, so its
 * transcript says so and its agent is told on its next turn, and the live
 * session waits on the new owner from now on. A process that has ended,
 * kept in the map for a minute after, is none: a stream opened since never
 * listens to it, so the change goes to the store and its streams.
 */
export async function noteOwner(sessionId: string, owner: Actor | null, change: OwnerChange): Promise<void> {
  const live = running(sessionId);
  const payload = ownerChanged(owner, change);
  if (!live) return void (await stored(sessionId, "owner_changed", payload));
  live.ownerId = owner?.id ?? null;
  await live.noteOwnerChange(payload);
}

/** An `owner_changed` event's payload: who owns the work now, and how, with who changed it where someone did. */
function ownerChanged(owner: Actor | null, change: OwnerChange) {
  const by = change.how === "reassigned" && change.by ? { by: { id: change.by.id, name: change.by.name } } : {};
  return { owner: owner ? { id: owner.id, name: owner.name } : null, how: change.how, ...by };
}

/** The process carrying a session here, where one is: one that has ended counts as none. */
function running(sessionId: string) {
  const found = liveSessions.get(sessionId);
  return found && isLiveStatus(found.status) ? found : undefined;
}
