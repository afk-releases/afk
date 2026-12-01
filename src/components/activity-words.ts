import { aheadWords } from "@/lib/moment-words";
import type { ActivityColumn, ActivityWord } from "@/lib/domain/todos";

/** The seven columns' words (AFK-573, AFK-1747, AFK-2290) — the board's headers, an epic's member row and a ref's hover card naming where its todo is. */
export const ACTIVITY_COLUMN_LABEL: Record<ActivityColumn, string> = {
  needs_you: "Waiting on people",
  blocked: "Blocked",
  building: "Building",
  verifying: "Verifying",
  landing: "Landing",
  proving: "Proving",
  done: "Done",
};

/** What hovering each column's header says: who a card there waits on (Verifying's and Proving's from AFK-1676's design), and in the flow's four that a Do queued to resume there sits there too (AFK-4932). Each names every wait kind whose card sits in its column (AFK-11235). */
export const ACTIVITY_COLUMN_HINT: Record<ActivityColumn, string> = {
  needs_you: "Waiting on a person: a question, an Accept, an install, a stalled session, an ask, or a park nothing will wake. Each card shows who",
  blocked: "Waiting on something else: another todo, a peer, a role, a copy in the sandbox, room in the cell for a copy, or the outside world",
  building: "A session is working on it, or the Do is queued to resume the work once a Do slot is free",
  verifying: "The Verify is reviewing the work against the product's policies before it lands, or the Do is queued to ask again once a Do slot is free",
  landing: "The landing is queued, running on the lander, or open as a pull request on GitHub for the repo, or the Do is queued to land it once a Do slot is free",
  proving: "Landed, and waiting on proof: a tier carrying the commit, a soak, or a timed check, or the Do is queued to prove it once a Do slot is free",
  done: "Closed, and held until the work is pushed and the hours are up",
};

/** What an empty column says (AFK-1991): what shows there, and when. */
export const ACTIVITY_COLUMN_EMPTY: Record<ActivityColumn, string> = {
  needs_you: "A todo shows here while it waits on a person.",
  blocked: "A todo shows here while it waits on another todo, a peer, a role, a copy in the sandbox, room in the cell for a copy, or the outside world.",
  building: "A todo shows here while a session works on it, or while the Do waits for a slot to resume the work.",
  verifying: "A todo shows here while the Verify reviews the work, or while the Do waits for a slot to ask again.",
  landing: "A todo shows here while the landing is queued, running on the lander, or open as a pull request, or while the Do waits for a slot to land it.",
  proving: "A todo shows here once it has landed and waits on proof, or while the Do waits for a slot to prove it.",
  done: "A todo shows here once it closes, until the work is pushed and the hours are up.",
};

/** Up next's header and what hovering it says (AFK-3593): the head of the order, which has never started. */
export const UP_NEXT_LABEL = "Up next";
/** Up next with nothing that can start, and while its schedule is still being worked out after a restart (AFK-5094). */
export function upNextEmpty(reading: boolean): string {
  return reading ? "Working out what starts next…" : "Nothing in your Plan can start.";
}
/** Up next where the schedule behind it couldn't be read (AFK-8807): when afk reads it again, as Metrics' and Plan's failure lines say it. */
export function upNextUnread(retryAt: string, now = new Date()): string {
  return `Up next couldn't be read. afk reads it again at ${aheadWords(retryAt, now)}, and it shows here once it's in.`;
}
export const UP_NEXT_HINT = "What starts next, at the head of your Plan: as many as the cells' slots, plus two. None has started";

/** Where an Up next card sits in the queue, from 0: "next", then "2nd", "3rd", "4th" … "11th", "21st". */
export function upNextPlace(i: number): string {
  if (i === 0) return "next";
  const n = i + 1;
  const tail = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${tail}`;
}

/**
 * Each word a card on Activity says at its band's end, and its colour — one
 * map, because the card, a ref's hover card and an epic's member rows all say
 * it (AFK-563). The epic pane kept a copy of its own until then, and it had
 * drifted: no `resting`, no `compacting`, and `waiting` in the working colour.
 *
 * Which word a card says is `activityWord`'s. Why each one exists:
 *
 * It used to answer *will this move without me?* and nothing else, which is
 * why `parked` was the only one: it is the one card with no wash to say so,
 * and a card whose session needs you has had no word since AFK-186 because
 * its peach ground is the word.
 *
 * Three more since AFK-266, and they answer a second question the ground
 * cannot: *why has it stopped?* Two of them sit on a ground that is already
 * spoken for — `waiting` on the working mauve, `stalled` on the same peach a
 * question wears — so without the word they would be indistinguishable from
 * a session that is thinking, and from one that asked you something.
 * `finished` has a ground of its own and takes the word anyway, because a new
 * colour with nothing naming it is a colour you have to learn.
 *
 * `resting` is a parked Do that will be revived at an hour or on an event, so
 * it does not take `parked`'s warning; `queued` is one whose wait is over and
 * which resumes once a slot frees (AFK-4932), muted as a landing queued on
 * the lander is; `compacting` is a working session that
 * would otherwise look like one that has stopped talking (AFK-480).
 *
 * Nothing here pulses: a pulse in this app means a session is doing something.
 */
export const ACTIVITY_WORD: Record<ActivityWord, { text: string; className: string }> = {
  waiting: { text: "waiting", className: "text-muted-foreground" },
  stalled: { text: "stalled", className: "text-warning" },
  finished: { text: "finished", className: "text-success" },
  parked: { text: "parked", className: "text-warning" },
  resting: { text: "resting", className: "text-muted-foreground" },
  queued: { text: "queued", className: "text-muted-foreground" },
  compacting: { text: "compacting", className: "text-muted-foreground" },
};
