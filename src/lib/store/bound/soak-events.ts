import { makeSoakEvents } from "../soak-events";
import { connection } from "./connection";

/** `makeSoakEvents` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const soakEventsArea = makeSoakEvents(connection.db);

export const { claimSoakEvent, endSoakEvent, soakEventsOf, soakEventsOfCommit, interruptSoakEvents } = soakEventsArea;
