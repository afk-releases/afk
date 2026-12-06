import { makeStallReadings } from "../stall-readings";
import { connection } from "./connection";

/** `makeStallReadings` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const stallReadingsArea = makeStallReadings(connection.db);

export const {
  addStallTallies,
  stallReadingsBetween,
  noteStallSpell,
  countLongStalls,
  untoldStallSpells,
  standingStallSpells,
  claimStallSpells,
  unclaimStallSpells,
  pruneStallReadings,
} = stallReadingsArea;
