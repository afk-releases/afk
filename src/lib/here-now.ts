import type { Actor } from "./domain/jobs";
import { nudge } from "./live";

/**
 * Who is here now in a session (AFK-1038): the people with its transcript
 * open, by person, so Details' *Here now* and the phone's header can show
 * each with a green dot.
 *
 * A viewer is an open transcript stream, which `SessionPanel` holds only
 * while its document is visible, and which counts only while someone is
 * using the page and is a person (AFK-3107: the stream route arrives no
 * idle page's stream and no software's), so this counts eyes as `addViewer` does —
 * but per person, and whether or not a process carries the session, since a
 * resting session is read too. Kept in this process's memory, on
 * `globalThis` so the stream route and the details route, bundled apart,
 * read the same one. A restart empties it, and each browser's reconnect
 * fills it again.
 */

export interface HereNow {
  id: string;
  name: string;
}

type Listener = (here: HereNow[]) => void;

interface SessionHere {
  /** Each person's open streams: two tabs are one person here, until both close. */
  people: Map<string, { actor: Actor; streams: number }>;
  listeners: Set<Listener>;
}

const g = globalThis as unknown as { __afkHereNow?: Map<string, SessionHere> };

function table(): Map<string, SessionHere> {
  return (g.__afkHereNow ??= new Map());
}

function entry(sessionId: string): SessionHere {
  const t = table();
  let e = t.get(sessionId);
  if (!e) {
    e = { people: new Map(), listeners: new Set() };
    t.set(sessionId, e);
  }
  return e;
}

/** Who is here now in a session, in the order they arrived. */
export function hereNow(sessionId: string): HereNow[] {
  const e = table().get(sessionId);
  if (!e) return [];
  return [...e.people.values()].map(({ actor }) => ({ id: actor.id, name: actor.name }));
}

/**
 * Tell this session's listeners, and every board (AFK-1593): Explorations'
 * rows carry who is here, which no table holds, so the hand nudge is what
 * tells the memoised list (AFK-729) to read it again.
 */
function announce(sessionId: string, e: SessionHere) {
  nudge();
  const here = hereNow(sessionId);
  for (const l of e.listeners) {
    try {
      l(here);
    } catch {
      // A listener's stream that has gone is its own cleanup's business.
    }
  }
}

/** Forget a session nobody is here in or listening to. */
function tidy(sessionId: string, e: SessionHere) {
  if (e.people.size === 0 && e.listeners.size === 0) table().delete(sessionId);
}

/**
 * A person opened the session's transcript: here until the release, which
 * is idempotent, as `addViewer`'s is. Null where no person is named (a
 * machine, a test), who is counted nowhere.
 */
export function arrive(sessionId: string, actor: Actor | null): () => void {
  if (!actor) return () => {};
  const e = entry(sessionId);
  const was = e.people.get(actor.id);
  if (was) was.streams++;
  else e.people.set(actor.id, { actor, streams: 1 });
  if (!was) announce(sessionId, e);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const now = e.people.get(actor.id);
    if (!now) return;
    now.streams--;
    if (now.streams > 0) return;
    e.people.delete(actor.id);
    announce(sessionId, e);
    tidy(sessionId, e);
  };
}

/** Hear every change to who is here in a session; hand back the unsubscribe. */
export function onHere(sessionId: string, listener: Listener): () => void {
  const e = entry(sessionId);
  e.listeners.add(listener);
  return () => {
    e.listeners.delete(listener);
    tidy(sessionId, e);
  };
}
