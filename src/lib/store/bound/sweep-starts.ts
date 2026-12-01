import { makeSweepStarts } from "../sweep-starts";
import { connection } from "./connection";

/** `makeSweepStarts` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const sweepStartsArea = makeSweepStarts(connection.db);

export const {
  recordSweepStart,
  sweepStartsBetween,
  sweepStartsSince,
} = sweepStartsArea;
