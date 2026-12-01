import { isLiveStatus, needsYou, restReadFor, type SessionRest, type SessionStatus } from "@/lib/domain/sessions";

/**
 * The wash a live session paints the row or card it sits on.
 *
 * One map, so the master row, the backlog row, the exploration row and a
 * ref's hover card cannot disagree about what green means. Activity's cards
 * keep their own, keyed by `ActivityCardState`, because a card says two more
 * things than a row can — `parked` and `done`.
 *
 * Empty string for a session that is over, and for none at all: those rows
 * take the surface's own ground — unless it left a stored card (AFK-588),
 * which is a question to you however the session ended.
 */
export function sessionWash(
  status: SessionStatus,
  rest: SessionRest | null | undefined,
  asks: number,
  /** Whose read counts (AFK-1132): the reader's own, where they name a person. */
  readerId?: string | null,
): string {
  if (asks > 0) return "bg-warning-wash";
  if (!isLiveStatus(status)) return "";
  if (needsYou(status, rest, asks)) return "bg-warning-wash";
  // Delivered, and nobody has opened it yet — news rather than work, and the
  // one ground here that is not asking for your hand (AFK-266). Read it and
  // the row falls back to the working wash, which is what it is: a live
  // session with nothing more to say.
  if (status === "idle" && rest?.state === "finished" && !restReadFor(rest, readerId)) return "bg-success-wash";
  return "bg-primary-wash";
}
