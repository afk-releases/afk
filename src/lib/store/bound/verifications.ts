import { makeVerifications } from "../verifications";
import { connection } from "./connection";

/** `makeVerifications` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const verificationsArea = makeVerifications(connection.db);

export const {
  createVerification,
  getVerification,
  verificationOfSession,
  verificationsOf,
  verificationsOfTodos,
  verifyRoundsOf,
  queuedVerifications,
  runningVerifications,
  verdictRoundsFor,
  findingsCiting,
  startVerification,
  requeueVerification,
  noteVerifyStartFailure,
  endVerification,
  endJudgedPass,
  clauseRefusedOf,
  addClauseRefused,
} = verificationsArea;
