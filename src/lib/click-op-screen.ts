/**
 * Who may see and take a click op driver's screen (AFK-10221), apart from
 * the driver itself so the screen channel in pty-server.ts reads it without
 * taking in the driver's world.
 */
import type { Actor } from "./domain/jobs";
import { CLICK_OP_LIVE_STATES, type ClickOpRun } from "./domain/click-ops";
import { clickOpRunOfSession } from "./store/bound/click-op-runs";

/** Why a driver's run refuses this person its screen, or null where they are its approver: a run with no approver id refuses everyone. */
function approverOnly(run: ClickOpRun, personId: string | null, what: string): string | null {
  if (run.approver.id && personId === run.approver.id) return null;
  return run.approver.id ? `Only ${run.approver.name}, who approved this run, may ${what}` : `Nobody may ${what}: afk can't say who approved this run`;
}

/**
 * Why this person may not take control of a driver's screen, or null (the
 * Security standard's *Click ops › Sign-in*, AFK-10221 criterion 4): from
 * the run's start until it ends, only its approver may.
 */
export async function controlRefusal(sessionId: string, person: Actor | null): Promise<string | null> {
  const run = await clickOpRunOfSession(sessionId);
  if (!run) return null;
  if (!CLICK_OP_LIVE_STATES.includes(run.state)) return "This click op's run has ended";
  return approverOnly(run, person?.id ?? null, "take control of its screen");
}

/**
 * Why this person may not see a driver's screen, its frames or its list of
 * screens, or null (AFK-10221 criterion 4): while its run is live, only the
 * run's approver may, since a key a platform shows once streams in live
 * frames before it is marked. A session that is no driver's, or whose run
 * has ended, refuses nobody here.
 */
export async function screenRefusal(sessionId: string, personId: string | null): Promise<string | null> {
  const run = await clickOpRunOfSession(sessionId);
  if (!run || !CLICK_OP_LIVE_STATES.includes(run.state)) return null;
  return approverOnly(run, personId, "watch its screen while it runs");
}
