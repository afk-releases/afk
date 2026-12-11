import type { SessionEvent } from "./domain/chrome-status";

/**
 * Events written straight to the store for a session no process here
 * carries (AFK-13835): an idle session's change of owner, say. A process's
 * own events reach its viewers on its emitter; these have no emitter, so
 * each open stream of the session listens here instead and relays them, and
 * a second tab hears the change without reconnecting.
 *
 * Kept in this process's memory, on `globalThis` as `here-now.ts` keeps its
 * listeners, so the routes that write and the stream route, bundled apart,
 * share one table.
 */

type Listener = (event: SessionEvent) => void;

const g = globalThis as unknown as { __afkStoredEvents?: Map<string, Set<Listener>> };

function table(): Map<string, Set<Listener>> {
  return (g.__afkStoredEvents ??= new Map());
}

/** Hear every event written to the store for a session; hand back the unsubscribe. */
export function onStoredEvent(sessionId: string, listener: Listener): () => void {
  const t = table();
  let listeners = t.get(sessionId);
  if (!listeners) t.set(sessionId, (listeners = new Set()));
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && t.get(sessionId) === listeners) t.delete(sessionId);
  };
}

/** Tell a session's listeners of an event just written to the store. A listener that throws fails nobody's write. */
export function tellStored(event: SessionEvent): void {
  for (const l of table().get(event.sessionId) ?? []) {
    try {
      l(event);
    } catch {
      // A listener's stream that has gone is its own cleanup's business.
    }
  }
}
