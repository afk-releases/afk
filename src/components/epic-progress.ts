import type { EpicProgress } from "@/lib/domain/todos";

/**
 * An epic's progress line (AFK-208) — `1 of 5 done · 1 in flight` — the one
 * sentence its container, its pane and its hover card all say, so the three
 * cannot word it differently. Where it names its home, the caller adds that:
 * only the container and the pane know whether it is elsewhere. It was the
 * yield line until AFK-228: an exploration yields, and an epic makes
 * progress. It counted the epic's documents until AFK-1318: an epic owns
 * none, and the hover card counts who drew it instead (`drawnByPart`).
 */
export function epicProgressLine(y: EpicProgress): string {
  const parts = epicProgressParts(y);
  return [parts.done, parts.inFlight].filter(Boolean).join(" · ");
}

/**
 * The line's two counts, worded, for the pane, which weights them: the done
 * count leads, and in flight is mauve as a live session is, and null where it
 * is nothing.
 */
export function epicProgressParts(y: EpicProgress): { done: string; inFlight: string | null } {
  return {
    done: y.members === 0 ? "no todos yet" : `${y.done} of ${y.members} done`,
    inFlight: y.inFlight > 0 ? `${y.inFlight} in flight` : null,
  };
}

/** How many sessions drew an epic, as the hover card ends its line (AFK-1318); null where none did. */
export function drawnByPart(sessions: number): string | null {
  return sessions > 0 ? `drawn by ${sessions} ${sessions === 1 ? "session" : "sessions"}` : null;
}

/** Every member's state in counts, as the epic's page says under its bar (AFK-3453): `0 of 8 done · 1 in flight · 7 open`, open
 * counting only what no session is on, as the bar draws it. */
export function epicCountsLine(y: EpicProgress): string {
  if (y.members === 0) return "no todos yet";
  const open = Math.max(0, y.open - y.inFlight);
  return [`${y.done} of ${y.members} done`, y.inFlight > 0 ? `${y.inFlight} in flight` : null, open > 0 ? `${open} open` : null]
    .filter(Boolean)
    .join(" · ");
}
