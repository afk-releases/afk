import { makePlanVerifications } from "../plan-verifications";
import { connection } from "./connection";

/** `makePlanVerifications` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const planVerificationsArea = makePlanVerifications(connection.db);

export const {
  createPlanVerification,
  getPlanVerification,
  planVerificationOfSession,
  planVerificationsOf,
  runningPlanVerifications,
  setPlanVerificationSession,
  endPlanVerification,
} = planVerificationsArea;
