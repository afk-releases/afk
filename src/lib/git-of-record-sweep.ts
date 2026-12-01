import type { ClockSpec } from "./clock";
import { installations, installationsReadAt, readAppReady } from "./git-of-record";
import { appInstallsMoved } from "./connections/app-move";

/**
 * The App's installations, read off every look (AFK-5336). A server holds
 * its reading in memory, so a new leader holds none until something asks
 * GitHub, and a reading past its five minutes made Settings' Apps and
 * integrations card, a session's briefing and the lander wait on GitHub's calls. This
 * clock reads them as the server leads and every
 * {@link GIT_OF_RECORD_READ_MS} after, so the reading is never past its
 * hold where a caller that acts on it looks. A tick skips where a reading
 * landed within {@link GIT_OF_RECORD_RECENT_MS}, a look's or a briefing's.
 * A failed reading keeps the one before and its error beside it
 * (`readInstallations`), and the next tick tries again. Its first tick
 * also moves the installations into their clients' connections, once
 * (AFK-9812), so the move never waits for a look.
 */
export const GIT_OF_RECORD_READ_MS = 4 * 60_000;
export const GIT_OF_RECORD_RECENT_MS = 60_000;

/** One tick: what it did, for the clock's status. */
export async function readInstallationsTick(now = Date.now()): Promise<"no App" | "read lately" | "read"> {
  const app = await readAppReady();
  if (!app) return "no App";
  await appInstallsMoved();
  const at = installationsReadAt();
  if (at !== null && now - at < GIT_OF_RECORD_RECENT_MS) return "read lately";
  await installations({ app, fresh: true });
  return "read";
}

export const gitOfRecordClock: ClockSpec = {
  name: "git of record reading",
  everyMs: GIT_OF_RECORD_READ_MS,
  first: "now",
  on: "hub",
  enabled: () => !process.env.VITEST,
  tick: () => readInstallationsTick(),
};
