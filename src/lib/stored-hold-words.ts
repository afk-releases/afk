import { formatDay } from "./scheduled";
import type { RoleHold, RoleHoldEvent } from "./store/role-holds";

/**
 * How a role's stored hold (AFK-11121) is named: its event in words, and
 * the label its wake is titled by on Activity, as the UX manager gave them.
 * A label names its event rather than the bare word "hold", since the ops
 * manager's release and target holds wait on the same events.
 */

/** Each event kind in words, as a title and a tool's answer say it. */
const EVENT_WORDS: { [K in RoleHoldEvent["kind"]]: (event: Extract<RoleHoldEvent, { kind: K }>) => string } = {
  closes: (e) => `${e.todo} is done`,
  lands: (e) => `${e.todo} lands`,
  ask_closes: (e) => `${e.todo} closes`,
  delivery: (e) => `${e.target} carries ${e.repo} ${e.commit.slice(0, 7)}`,
  date: (e) => `on ${formatDay(e.day)}`,
  question: (e) => `${e.todo} asks`,
};

/** A hold's event, as a title and a tool's answer say it: "AFK-4954 is done", "hub carries afk 7344f0b", "on 1 Dec 2026". */
export function holdEventWords(event: RoleHoldEvent): string {
  return (EVENT_WORDS[event.kind] as (e: RoleHoldEvent) => string)(event);
}

/** What a hold is owed at, as its label leads: "Owed when AFK-4954 is done", or "Owed on 1 Dec 2026". */
export function owedWords(event: RoleHoldEvent): string {
  return event.kind === "date" ? `Owed ${holdEventWords(event)}` : `Owed when ${holdEventWords(event)}`;
}

/** The label a hold's wake is titled by: owed at its event, or lapsed, with Lapsed first, since a list cuts a title from its end. */
export function holdLabel(hold: Pick<RoleHold, "event">, as: "due" | "lapsed"): string {
  return as === "due" ? owedWords(hold.event) : `Lapsed: ${owedWords(hold.event).replace(/^Owed/, "owed")}`;
}
