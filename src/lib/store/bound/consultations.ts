import { makeConsultations } from "../consultations";
import { connection } from "./connection";

/** `makeConsultations` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const consultationsArea = makeConsultations(connection.db);

export const {
  getConsultation,
  latestConsultation,
  createConsultation,
  recordAsk,
  answerAsk,
  bindConsultation,
  consultationsForAmendments,
  consultationsOfChange,
} = consultationsArea;
