import type { SessionStatus } from "./domain/sessions";

/**
 * What a restart of this instance would cut short (AFK-912): its live
 * sessions mid-turn. A session sitting in a live card is one of them, since
 * the card is a tool call its turn holds open. A stored card is not: it is a
 * row, and afk's integration tier keeps its board across a restart
 * (AFK-905), so a card and its parked asker outlive the restart as they are.
 *
 * Read over `GET /api/in-flight` by the lander of the afk whose landing
 * restarts this one, which holds that restart while the list is not empty.
 */
export const MID_TURN: readonly SessionStatus[] = ["starting", "running", "awaiting_permission", "retrying", "compacting"];

export interface TurnInFlight {
  id: string;
  status: SessionStatus;
  /** When `status` last changed, ISO. */
  since: string;
  job: string | null;
}

export function turnsInFlight(
  live: { id: string; status: SessionStatus; statusSince: string; known: { job: string } | null }[],
): TurnInFlight[] {
  return live
    .filter((s) => MID_TURN.includes(s.status))
    .map((s) => ({ id: s.id, status: s.status, since: s.statusSince, job: s.known?.job ?? null }));
}
