import { makeHeldWakes } from "../held-wakes";
import { connection } from "./connection";

/** `makeHeldWakes` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const heldWakesArea = makeHeldWakes(connection.db);

export const { noteHeldWake, dueHeldWakes, claimHeldWakes, unclaimHeldWakes, pruneHeldWakes } = heldWakesArea;
