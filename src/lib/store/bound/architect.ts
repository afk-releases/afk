import { makeArchitect } from "../architect";
import { connection } from "./connection";

/** `makeArchitect` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const architectArea = makeArchitect(connection.db);

export const {
  getArchitectState,
  setArchitectInterval,
  stampArchitectCheck,
  stampArchitectWake,
  stampArchitectLane,
  stampArchitectPairs,
} = architectArea;
