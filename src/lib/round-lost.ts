import { getSession } from "./store/bound/sessions";
import { isLiveStatus } from "./domain/sessions";
import { roundGone, type RoundGrace, type RoundSession } from "./verify-rounds";
import { liveSessions } from "./live-sessions";
import { launchManager } from "./session-spec";

/*
 * Whether a running round's session has gone, apart from the kinds'
 * adapters in `verify-kinds.ts`: `plan-verify.ts` reads it, and the plan
 * adapter calls `plan-verify.ts` (AFK-5214).
 */

/** A round's session as `roundGone` reads it: live in this process, its row's status, and whether a revive is bringing it back. */
export async function roundSessionOf(sessionId: string): Promise<RoundSession> {
  const live = liveSessions.get(sessionId);
  if (live && isLiveStatus(live.status)) return { live: true, status: live.status };
  const reviving = launchManager().reviving(sessionId);
  const row = await getSession(sessionId);
  return { live: false, status: row?.status ?? null, ...(reviving || launchManager().reviving(sessionId) ? { reviving: true } : {}) };
}

/** Whether a running round's session has gone without a verdict, by its kind's grace. */
export async function roundLost(r: { sessionId: string | null; createdAt: string; startedAt?: string | null }, grace: RoundGrace, now = Date.now()): Promise<boolean> {
  return roundGone(r, r.sessionId ? await roundSessionOf(r.sessionId) : null, grace, now);
}
