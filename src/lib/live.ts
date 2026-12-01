/**
 * "Something changed" — the one signal the browser is sent, and where it
 * comes from (AFK-274, ADR 0032).
 *
 * Every view in the app used to find out that a session had written
 * something by asking again five seconds later. This is the other direction:
 * the platform says *that* something changed, and each hook refetches its own
 * endpoint. The nudge carries no topic on purpose — no table, no id, no
 * product. A nudge that named what it touched would have to be kept in step
 * with every write in the store, and the cost of getting it wrong is a view
 * that silently stops updating. The cost of being coarse is a few extra
 * fetches, which is next to nothing.
 *
 * Almost every nudge comes from one place: the wrap `openStore` puts around
 * the connection (`store/index.ts`), so a statement that writes says so. The
 * exceptions are the state that is not in the database at all, such as a
 * terminal's shells in `shell-pods/shells.ts`, which call `nudge()` by hand.
 *
 * The hub is on `globalThis` for the same reason the store and the shell map
 * are: a dev server's hot reload must not leave half the app nudging a hub
 * nobody is listening to.
 */

import { inPress, notePress } from "./request-note";

/**
 * How long the hub stays quiet after a broadcast.
 *
 * A running session writes to the store often — its status, a permission
 * request, a todo it closes, a doc, its spend at the turn's end — so a plain
 * debounce would fan out continuously for as long as anything is working,
 * and each fan-out is a refetch per mounted hook. That would cost more than
 * the polling this replaces. (The SDK's own transcript lines, deltas and
 * all, are the one session write that says nothing (AFK-504): they reach
 * their viewers over the session's SSE stream, and a board refetching once
 * a second for them refetched what had not changed.)
 *
 * So: leading edge, then a cooldown. The first write after a quiet moment
 * goes out at once, which is the case the whole change is for — a todo
 * closing on a board nobody is otherwise touching. Everything else in the
 * next second collapses into one trailing broadcast. One a second is, at
 * worst, about what a page cost when every hook polled at five.
 */
export const COOLDOWN_MS = 1000;

interface Hub {
  /** Bumped on every broadcast. The browser uses it for nothing but logging. */
  counter: number;
  listeners: Set<(counter: number) => void>;
  /** Non-null while the cooldown is running. */
  timer: ReturnType<typeof setTimeout> | null;
  /** A write arrived during the cooldown, so one more broadcast is owed. */
  owed: boolean;
  /** Bumped on every change, at once, cooldown or not: see `changeCount`. */
  changes: number;
  /** Bumped by every hand nudge: see `memoryVersion`. */
  memory: number;
}

const g = globalThis as unknown as { __afkLiveHub?: Hub };

function hub(): Hub {
  return (g.__afkLiveHub ??= { counter: 0, listeners: new Set(), timer: null, owed: false, changes: 0, memory: 0 });
}

/** How many broadcasts this process has made. */
export function liveCounter(): number {
  return hub().counter;
}

/**
 * Something held in memory changed: run state, the release, the todos being
 * classified, a terminal, a Mac, the queue. Cheap enough to call from
 * anywhere, including from inside a transaction — see the note in
 * `store/index.ts` about why a broadcast mid-transaction cannot show a
 * browser a torn read.
 *
 * It also bumps `memoryVersion`, which every memoised read's vector holds
 * (ADR 0062): the state a hand nudge stands for is in no table, so nothing
 * else would tell the memo it moved. Inside a person's press it is a press
 * (AFK-9105), which breaks the Inbox's and status's settle.
 */
export function nudge(): void {
  const h = hub();
  h.memory = (h.memory ?? 0) + 1;
  if (inPress()) notePress();
  nudgeForWrite();
}

/**
 * A write to the store: the seam's nudge (`onWrite` in `store/bound/connection.ts`). The memo
 * learns of it from the tables the write bumped, so it leaves
 * `memoryVersion` alone.
 */
export function nudgeForWrite(): void {
  const h = hub();
  h.changes = (h.changes ?? 0) + 1;
  send(h);
}

/**
 * Broadcast now, or owe one broadcast at the cooldown's end. The trailing
 * broadcast is no change of its own, so it leaves `changes` alone: counted
 * again, it moved `changeCount` up to a second after the writes it stood
 * for, under a reader that had already taken them in (AFK-7325).
 */
function send(h: Hub): void {
  if (h.timer) {
    h.owed = true;
    return;
  }
  broadcast(h);
  h.timer = setTimeout(() => {
    h.timer = null;
    if (!h.owed) return;
    h.owed = false;
    send(h);
  }, COOLDOWN_MS);
  // Never a reason for a pending broadcast to hold the process up.
  h.timer.unref?.();
}

/**
 * How many changes this process has heard of: every nudge, and every write
 * this process committed (`noteChange`), counted the moment it happens
 * rather than at the broadcast the cooldown may hold back. A read the server
 * keeps for its callers (`inbox.ts`'s shared Inbox, AFK-723) stands only
 * while this has not moved: on Postgres a write's nudge comes back through
 * LISTEN a round trip later, and a page that refetched after its own write
 * in that gap would otherwise be served the read from before it.
 */
export function changeCount(): number {
  return hub().changes;
}

/** How many hand nudges this process has had: the in-memory half of a memoised read's vector. */
export function memoryVersion(): number {
  return hub().memory ?? 0;
}

/** A write this process has just committed: the store's synchronous half of the nudge. */
export function noteChange(): void {
  const h = hub();
  h.changes = (h.changes ?? 0) + 1;
}

function broadcast(h: Hub): void {
  h.counter += 1;
  for (const listener of h.listeners) {
    try {
      listener(h.counter);
    } catch {
      // One browser's socket failing is not the others' problem, and it is
      // about to close anyway.
    }
  }
}

/** Listen for nudges until the returned function is called. */
export function onNudge(listener: (counter: number) => void): () => void {
  const h = hub();
  h.listeners.add(listener);
  return () => {
    h.listeners.delete(listener);
  };
}

/** How many browsers are attached to the live channel right now. */
export function liveListenerCount(): number {
  return hub().listeners.size;
}
