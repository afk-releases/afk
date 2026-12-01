import { planVerificationOfSession } from "./store/bound/plan-verifications";
import { rangeReviewOfSession } from "./store/bound/range-reviews";
import { sessionVerifyKindOf } from "./store/bound/sessions";
import { verificationOfSession } from "./store/bound/verifications";
import type { PlanVerification, RangeReview, Verification } from "./domain/chrome-status";
import type { VerifyKind } from "./verify-rounds";

/**
 * A Verify session's round, read from the store alone (AFK-2008), below
 * `verify-kinds.ts`, which re-exports it: so what asks only whether a
 * session's round still runs, as the scratch sweep does, never loads the
 * Verify's briefings and wakes (AFK-6167).
 */

/** Each kind's round record. */
export type RoundRecord = { change: Verification; plan: PlanVerification; range: RangeReview };

/** A Verify session's round, by its kind, with what the round is of: a todo, an exploration or a target. */
export type RoundOf = {
  [K in VerifyKind]: { kind: K; round: RoundRecord[K]; subject: K extends "change" ? { todoId: string } : K extends "plan" ? { explorationSessionId: string } : { target: string } };
}[VerifyKind];

const READ: { [K in VerifyKind]: (sessionId: string) => Promise<Extract<RoundOf, { kind: K }> | null> } = {
  change: async (id) => {
    const round = await verificationOfSession(id);
    return round ? { kind: "change", round, subject: { todoId: round.todoId } } : null;
  },
  plan: async (id) => {
    const round = await planVerificationOfSession(id);
    return round ? { kind: "plan", round, subject: { explorationSessionId: round.explorationSessionId } } : null;
  },
  range: async (id) => {
    const round = await rangeReviewOfSession(id);
    return round ? { kind: "range", round, subject: { target: round.target } } : null;
  },
};

/**
 * Which kind of Verify a session is, and its round: the one place that asks
 * (AFK-2008). The kind its start wrote names the table to read; a row
 * written without one (a hub's old leader during a rolling update) is found
 * by the table holding its round. Null for every session that isn't a
 * Verify, and for one whose round is gone. `sessionVerifyKind` is its SQL
 * twin.
 */
export async function roundOfSession(sessionId: string): Promise<RoundOf | null> {
  const kind = await sessionVerifyKindOf(sessionId);
  for (const k of kind ? [kind] : (["range", "plan", "change"] as const)) {
    const found = await READ[k](sessionId);
    if (found) return found;
  }
  return null;
}
