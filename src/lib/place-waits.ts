import type { PlaceWaits, TodoPlacing } from "./domain/todos";

type Why = TodoPlacing["blockedBy"][number]["why"];

/**
 * What a need Place leaves as it is waits on, by its word (AFK-12976): four
 * wait on a person's act, and a scheduled need on its own day, which a person
 * can bring forward by surfacing it. Keyed by every word, so a new one has to
 * say which.
 */
const WAITS_ON: Record<Why, keyof PlaceWaits> = {
  iced: "decision",
  stopped: "decision",
  parked: "decision",
  "won't do": "decision",
  scheduled: "day",
};

/** What the needs with these words wait on, together: Place's words over them read it. */
export function placeWaits(whys: readonly Why[]): PlaceWaits {
  return {
    decision: whys.some((why) => WAITS_ON[why] === "decision"),
    day: whys.some((why) => WAITS_ON[why] === "day"),
  };
}
