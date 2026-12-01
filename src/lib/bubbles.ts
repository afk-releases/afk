import { format } from "date-fns/format";
import { isSameDay } from "date-fns/isSameDay";

/**
 * How people's messages sit in a transcript (AFK-1038, the multi-user
 * design's *A session two people are steering*): consecutive messages from one
 * person are a run, drawn as one stack of bubbles with their name above the
 * first and their avatar and the tail beside the last. A centred time sits
 * above a run where a gap opened before it.
 */

/** A pause this long between people's messages earns a time above the next. */
export const STAMP_GAP_MS = 10 * 60_000;

/** A person's message as the runs read it: who typed it (none on a row from before people were named) and when. */
export interface Said {
  personId: string | null;
  at: string | null;
}

/**
 * Whether `next` carries on `prev`'s run: the same person, nothing else said
 * between (the caller's to know), and no gap that earns a stamp.
 */
export function continuesRun(prev: Said, next: Said): boolean {
  return prev.personId === next.personId && !gapBetween(prev, next);
}

/** Whether a stamp goes between two people's messages. */
export function gapBetween(prev: Said | null, next: Said): boolean {
  if (!next.at) return false;
  if (!prev?.at) return true;
  return new Date(next.at).getTime() - new Date(prev.at).getTime() >= STAMP_GAP_MS;
}

/**
 * A stamp's words: the day and the time where the day is new since the last
 * stamp (or there was none), else the time alone — "Today 10:12", then
 * "10:18", then "Yesterday 16:40" or "Tue 13 Oct 09:05".
 */
export function stampText(at: string, previousStamp: string | null, now: Date = new Date()): string {
  const d = new Date(at);
  const time = format(d, "HH:mm");
  if (previousStamp && isSameDay(new Date(previousStamp), d)) return time;
  if (isSameDay(d, now)) return `Today ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameDay(d, yesterday)) return `Yesterday ${time}`;
  return format(d, "EEE d MMM HH:mm");
}
