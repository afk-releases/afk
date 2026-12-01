import { makeGuardrailHolds } from "../guardrail-holds";
import { connection } from "./connection";

/** `makeGuardrailHolds` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const guardrailHoldsArea = makeGuardrailHolds(connection.db);

export const {
  getGuardrailHold,
  createGuardrailHold,
  guardrailHoldFor,
  openGuardrailHolds,
  recentlySettledGuardrailHolds,
  listGuardrailHolds,
  settledGuardrailHolds,
  guardrailPageHolds,
  noteGuardrailLanding,
  markJudgeAsked,
  unmarkJudgeAsked,
  unmarkJudgeAskedAt,
  judgeGuardrailHold,
  widenGuardrailHold,
  markGuardrailWidened,
  declineGuardrailWidening,
  wideningGuardrailHolds,
  markHoldTold,
  markHoldUntold,
} = guardrailHoldsArea;
