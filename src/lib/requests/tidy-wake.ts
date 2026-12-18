import type { ClockSpec } from "../clock";
import { log } from "../log";
import { claimTidies, releaseTidy } from "../store/bound/teams";

/**
 * Tidying a team's requests before a booked conversation (AFK-14298, part E
 * of AFK-14150's plan). A day before the next conversation a team's holder
 * set, or at once where it is sooner, afk claims the date and starts a
 * `conversation` session that tidies the team's open requests across every
 * product of its client: it merges duplicates, closes what has since been
 * answered elsewhere, citing where, orders what is left and rewrites each
 * need to read cold. It writes no message, picks no channel and names no
 * sender: what it writes is the requests, and the holder raises them.
 */

/** How long before a conversation its tidy starts. */
export const TIDY_AHEAD_MS = 24 * 60 * 60_000;

/** How often the clock looks for a conversation coming within a day: a quarter of an hour. */
export const TIDY_EVERY_MS = 15 * 60_000;

/** The clock's name, which setting a team's next conversation nudges. */
export const TIDY_CLOCK = "team tidy";

/** A tidy to start: the team, the date it tidies for, and the session's title and first message. */
export interface TidyStart {
  teamId: string;
  clientId: string;
  team: string;
  for: string;
}

/** Starts a tidying session, returning its id, or null where another took the claim first. */
export type TidyStarter = (t: TidyStart) => Promise<string | null>;

/**
 * Claim each team whose next conversation is within a day and still ahead,
 * that has an open request and hasn't been tidied for that date, and start
 * its session. A claim whose start throws before it names the team's
 * tidier, or finds the claim moved on, is given back, so the next tick
 * claims it again. One that fails after naming it, as a launch that throws
 * or a process that never comes up, keeps the date claimed and that tidy
 * doesn't run, as a filed conversation's reader whose start fails leaves it
 * unread: the session's row shows it ended in error. The count started.
 */
export async function startDueTidies(start: TidyStarter, now: Date = new Date()): Promise<number> {
  const claimed = await claimTidies(now.toISOString(), new Date(now.getTime() + TIDY_AHEAD_MS).toISOString());
  let started = 0;
  for (const t of claimed) {
    try {
      if (await start({ teamId: t.id, clientId: t.clientId, team: t.name, for: t.for })) started++;
      else await releaseTidy(t.id, t.for);
    } catch (e) {
      log.warn("requests", `could not start the tidy of ${t.name}'s requests before ${t.for}: ${(e as Error).message}`);
      await releaseTidy(t.id, t.for);
    }
  }
  return started;
}

/** The tidy, every quarter of an hour, its first tick somewhere in the boot jitter; setting a team's next conversation nudges it. */
export const tidyClock: ClockSpec = {
  name: TIDY_CLOCK,
  everyMs: TIDY_EVERY_MS,
  on: "both",
  tick: async (now) => {
    const { sessionStarts } = await import("../session-starts");
    return startDueTidies((t) => sessionStarts.startTidier(t), now);
  },
};
