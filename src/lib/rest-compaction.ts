import type { ParkedWhy } from "./domain/activity";

/**
 * A Do compacts before a long rest (AFK-5687, epic AFK-5690). A Do woken
 * more than an hour after its last call writes its whole conversation to the
 * cache again, at 40 times the price of reading it warm: in the five days to
 * 7 Nov 2026, 978 such wakes at 200k or more cost $3,010. Compacted while the
 * cache is still warm, before its process ends, the wake writes a summary of
 * a few thousand tokens instead. AFK-5686's replay passed the keep-list it
 * sends (`REST_COMPACT_COMMAND`). Here is the gate, pure, and what the
 * compaction's record says.
 */

/** The context, by `sessionWarmth`, from which a Do compacts before a long rest. */
export const REST_COMPACT_CONTEXT = 200_000;

/**
 * How far ahead a `rest_until` must be to compact before it: rests on a Do's
 * own landing or Verify ended in a median of 11 and 12 minutes, all within 55,
 * so a short clock rest wakes warm anyway.
 */
export const REST_COMPACT_AHEAD_MS = 45 * 60_000;

/**
 * How many landings ahead of a Do's own queued landing make its wait on it
 * long enough to compact before (AFK-7344). A landing's own run ended within
 * the hour every time in the ten days to 19 Nov 2026, but its queue didn't:
 * each landing ahead added about 6 minutes, and of the waits that began
 * queued behind 10 or more, nearly every one passed an hour, while none
 * behind 8 or fewer did. At 9, about half did. In the week to 26 Nov the
 * queue moved about 5 minutes a landing, and 24 of the 27 compactions at 9
 * to 11 ahead woke within the hour, against 3 of 11 at 12 to 14 (AFK-10635).
 * The count is fitted to afk's own queue, at about 4 minutes a landing; a
 * repo whose landings take longer compacts sooner, by
 * `REST_COMPACT_LANDING_WAIT_MS` (AFK-13097).
 */
export const REST_COMPACT_LANDINGS_AHEAD = 12;

/**
 * How long a wait on its own queued landing must be estimated to last to
 * compact before it, at any count ahead (AFK-13097): the hour the cache
 * keeps a Do's conversation warm, past which its wake writes it all again.
 * The estimate is the landings ahead times the time its repo's queue takes
 * to move one on, plus its own median run (`landingWaitMs`). In the week to
 * 3 Dec 2026, a repo on another product whose landings ran a median of 34
 * minutes, one at a time, had 11 Dos queued 1 to 5 ahead wait 65 to 173
 * minutes and wake cold, which the count never compacted.
 */
export const REST_COMPACT_LANDING_WAIT_MS = 60 * 60_000;

/**
 * How many holders ahead of a Do in its cell's line for room make its wait
 * for room long enough to compact before (AFK-10635). In the two weeks to
 * 26 Nov 2026, of the room waits that began behind 5 or fewer parked ahead,
 * 212 of 223 ended within the hour, at a median of 12 to 14 minutes; behind
 * 6 or more, 74 of 127 did, and in the second week 26 of 61.
 */
export const REST_COMPACT_ROOM_AHEAD = 6;

/** How long a compaction before a rest may run before it is interrupted and the process ends as it would have. */
export const REST_COMPACT_CAP_MS = 3 * 60_000;

/**
 * How long a compaction the CLI says succeeded waits for its
 * `compact_boundary`, which carries the tokens before and after (AFK-7343):
 * the real CLI sends it about 60 ms after the status. Past this, or with
 * the process gone, it is recorded without figures.
 */
export const REST_COMPACT_BOUNDARY_MS = 2_000;

/**
 * Why a Do's turn ended finishing, as far as the gate reads it. `todo` is
 * a rest or wait its todo holds (`rest_until`, `wait_for`, a park on needs),
 * read off the todo; `sitting` and `held` the parks on its stored cards;
 * `park` afk's own park from its rest; `other` everything else that ends a
 * session: a refused token, an owner change, a cell's pause, the usage
 * window, a close, a Do's own `end_session`, an End.
 */
export type RestCause =
  | { kind: "todo"; todo: RestTodo }
  | { kind: "sitting" }
  | { kind: "held" }
  | { kind: "park"; why: ParkedWhy }
  | { kind: "other" };

/**
 * What the gate reads of a Do's todo, with what predicts how long a wait on
 * its own landing or a held change lasts (AFK-7344).
 */
export interface RestTodo {
  state: string;
  restAt: string | null;
  waitOn: { kind: string; amendment?: unknown; draft?: unknown; state?: string } | null;
  waitMetAt: string | null;
  /** On a wait on its own landing: how many landings are ahead of it while it is queued; null once it runs or has ended. */
  landingsAhead?: number | null;
  /** On a wait on its own landing: the mean time its repo's queue took to move one landing on over the week, while busy; null where nothing reads it. */
  landingPaceMs?: number | null;
  /** On a wait on its own landing: its repo's median run over the week; null where none landed. */
  landingRunMs?: number | null;
  /** On a wait on a held change: whether nothing judges it, its product's Security lead being off. */
  unjudged?: boolean;
  /** On a wait for room: how many holders are ahead of it in its cell's line. */
  roomAhead?: number;
}

/**
 * Whether a session compacts before its process ends (AFK-5687): a Do with
 * `REST_COMPACT_CONTEXT` or more, resting on a clock at least
 * `REST_COMPACT_AHEAD_MS` ahead, on a wait of any kind but its own Verify (a
 * park on needs included), on its stored cards, or parked by afk stalled or
 * still asking. A wait on its own landing only while the landing is queued
 * behind `REST_COMPACT_LANDINGS_AHEAD` or more, or its wait is estimated at
 * `REST_COMPACT_LANDING_WAIT_MS` or more (AFK-13097); on its own sandbox
 * copy only while the copy is queued, since one being made or installed is
 * ready within the hour (AFK-13097); and on a held change only
 * where a person settles it, an amendment or the standard's first draft, or
 * nothing judges it (AFK-7344): the Security lead's own verdict comes in a
 * minute or two. A wait for room only behind `REST_COMPACT_ROOM_AHEAD` or
 * more in its cell's line (AFK-10635). Not on afk's park after an hour on a
 * background task, whose cache is already cold, nor the gateway's refusal,
 * nor a wait already met, whose revive comes at once.
 */
export function restCompacts(job: string | null | undefined, contextTokens: number, cause: RestCause, now: number): boolean {
  if (job !== "do" || contextTokens < REST_COMPACT_CONTEXT) return false;
  return (CAUSE_COMPACTS[cause.kind] as (cause: RestCause, now: number) => boolean)(cause, now);
}

/** Whether each cause compacts, past the job and the context (AFK-5687). */
const CAUSE_COMPACTS: { [K in RestCause["kind"]]: (cause: Extract<RestCause, { kind: K }>, now: number) => boolean } = {
  sitting: () => true,
  held: () => true,
  park: (cause) => cause.why === "stalled" || cause.why === "asking",
  other: () => false,
  todo: (cause, now) => todoCompacts(cause.todo, now),
};

/** A rest or wait its todo holds: a wait by its kind, a rest by how far ahead it ends. */
function todoCompacts(todo: RestTodo, now: number): boolean {
  if (todo.state !== "open" || todo.waitMetAt) return false;
  if (todo.waitOn) return (WAIT_COMPACTS[todo.waitOn.kind] ?? (() => true))(todo);
  if (!todo.restAt) return false;
  return Date.parse(todo.restAt) - now >= REST_COMPACT_AHEAD_MS;
}

/** The kinds of wait that compact only where something predicts a long one; every other kind compacts. */
const WAIT_COMPACTS: Record<string, (todo: RestTodo) => boolean> = {
  verify: () => false,
  landing: (todo) =>
    todo.landingsAhead != null && (todo.landingsAhead >= REST_COMPACT_LANDINGS_AHEAD || (landingWaitMs(todo) ?? 0) >= REST_COMPACT_LANDING_WAIT_MS),
  copy: (todo) => todo.waitOn?.state === "queued",
  guardrail: (todo) => !!todo.waitOn?.amendment || !!todo.waitOn?.draft || !!todo.unjudged,
  room: (todo) => (todo.roomAhead ?? 0) >= REST_COMPACT_ROOM_AHEAD,
};

/**
 * How long a wait on its own queued landing is estimated to last
 * (AFK-13097): the landings ahead times the time its repo's queue takes to
 * move one on, plus its own median run. Null where nothing reads the pace.
 * Not `startsIn` (`landing-words.ts`), which a card's start reads: that
 * divides the queue by the depth of the train running at that moment, and
 * afk's train, held by room in its cell, comes and goes in depth, so a
 * shallow moment would put the hour at 6 or 7 ahead on afk's own repo. The
 * pace is read from the landings' ends over a week, trains and all.
 */
export function landingWaitMs(todo: Pick<RestTodo, "landingsAhead" | "landingPaceMs" | "landingRunMs">): number | null {
  if (todo.landingsAhead == null || todo.landingPaceMs == null) return null;
  return todo.landingsAhead * todo.landingPaceMs + (todo.landingRunMs ?? 0);
}

/**
 * How a compaction before a rest ended, as its `rest_compacted` event
 * records it: `compacted`, `failed` (the CLI said so, or its process went
 * first), `cut` at `REST_COMPACT_CAP_MS`, or `stopped` by a person's message,
 * Start or End.
 */
export type RestCompactEnd = "compacted" | "failed" | "cut" | "stopped";
