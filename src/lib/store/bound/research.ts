import { makeResearch } from "../research";
import { connection } from "./connection";

/** `makeResearch` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const researchArea = makeResearch(connection.db);

export const {
  recordResearchRun,
  listResearchRuns,
  getResearchRun,
} = researchArea;
