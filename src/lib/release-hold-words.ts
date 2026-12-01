import { format } from "date-fns/format";
import { boardFormat } from "./board-calendar";
import type { ReleaseHoldUntil, ReleaseHold } from "./domain/releases";
export type { ReleaseHoldUntil, ReleaseHold } from "./domain/releases";

/**
 * The ops manager's hold on new releases (AFK-5884, plan cedce622 part 1b):
 * what it is, and how it is said. While it stands, afk wakes the ops manager
 * for no new release to prepare or stage, and the version pop-out, under a
 * built release nothing has prepared, says why. Pure and in the browser's bundle, so the line reads the
 * reader's own zone; `release-hold.ts` reads whether it still stands.
 */

/**
 * A commit that takes a build past the hold: one a todo marked incident
 * landed on its repo (`landed`, AFK-8011), or one an open incident waits for
 * on the release target (`waits`, AFK-5884), with the todo's ref.
 */
export interface IncidentPast {
  ref: string;
  repoName: string;
  sha: string;
  by: "landed" | "waits";
}

/**
 * A build past the hold on incidents' commits no prepare wake has told
 * under it yet (AFK-8150): the hold, whether it still stands (one lifted as
 * its todo landed holds a build that lacks that landing), and each commit.
 */
export interface PastHold {
  hold: ReleaseHold;
  standing: boolean;
  incidents: IncidentPast[];
}

/** The prepare wake's subject for an incident's commit it took past a hold, told once a hold (AFK-8150). */
export const incidentSubject = (p: Pick<IncidentPast, "repoName" | "sha">) => `incident@${p.repoName}:${p.sha}`;

/** How a hold lifted: by its event, or at its 7-day bound. */
export type ReleaseHoldLift = "landed" | "closed" | "delivered" | "time" | "bound" | "hand";

/** Every hold lifts this long after it was set at most, so a forgotten one can't silence the ops manager for good. */
export const RELEASE_HOLD_LONGEST_MS = 7 * 24 * 60 * 60_000;

/** The longest `why` a hold takes: one sentence. */
export const RELEASE_HOLD_WHY_MAX = 200;

/** When a hold lifts at the latest: its 7-day bound. */
export function holdLatest(hold: Pick<ReleaseHold, "setAt">): string {
  return new Date(Date.parse(hold.setAt) + RELEASE_HOLD_LONGEST_MS).toISOString();
}

/** A day as the line says it: "Sat 22 Nov". */
const day = (at: string) => format(new Date(at), "EEE d MMM");

/** A day and a time as the line says it: "Sat 22 Nov, 18:00". */
const dayTime = (at: string) => format(new Date(at), "EEE d MMM, HH:mm");

/**
 * The event that lifts a hold, as the line words it: "AFK-1234 lands",
 * "devsquad-cell-fence is next delivered", "Sat 22 Nov, 18:00". A time is in
 * the reader's clock, where the browser words it, or in `zone` where the
 * server does: in UTC, saying so, for an agent, which reads its own clock
 * with `date -u` (AFK-8754).
 */
export function holdUntilWords(until: ReleaseHoldUntil, zone?: string): string {
  switch (until.kind) {
    case "lands":
      return `${until.ref} lands`;
    case "closes":
      return `${until.ref} closes`;
    case "delivered":
      return `${until.target} is next delivered`;
    case "time":
      if (zone === undefined) return dayTime(until.at);
      return `${boardFormat(until.at, "EEE d MMM, HH:mm", zone)}${zone === "UTC" ? " UTC" : ""}`;
  }
}

/** The line under a built release nothing has prepared while the hold stands: the reason the ops manager hasn't prepared it (AFK-5520). */
export function holdLine(hold: ReleaseHold): string {
  const latest = hold.until.kind === "time" ? "" : `, ${day(holdLatest(hold))} at the latest`;
  return `The ops manager is holding new releases back until ${holdUntilWords(hold.until)}${latest}. ${hold.why}`;
}

/** How a lifted hold went, as the wake after it says: "as AFK-1234 landed", "at its 7-day bound". */
export function holdLiftWords(until: ReleaseHoldUntil, as: ReleaseHoldLift): string {
  switch (as) {
    case "landed":
      return `as ${"ref" in until ? until.ref : "its todo"} landed`;
    case "closed":
      return `as ${"ref" in until ? until.ref : "its todo"} closed`;
    case "delivered":
      return `as ${until.kind === "delivered" ? until.target : "its target"} was delivered`;
    case "time":
      return "at its time";
    case "bound":
      return "at its 7-day bound";
    case "hand":
      return "by hand";
  }
}
