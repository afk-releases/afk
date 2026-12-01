import type { JourneyVerifyRound } from "./domain/sessions";
import type { VerifyRoundRow } from "./store/verifications";

/**
 * One Verify round as the journey and a todo's session list say it
 * (AFK-1747, AFK-2289). Apart from `todo-journey.ts`, so the session list
 * reads it without loading the journey (AFK-8853).
 */
export function journeyRound(r: VerifyRoundRow): JourneyVerifyRound {
  return {
    round: r.round,
    state: r.state,
    sessionId: r.sessionId,
    findings: r.state === "sent_back" ? r.findings : 0,
    at: r.endedAt ?? r.startedAt ?? r.createdAt,
  };
}
