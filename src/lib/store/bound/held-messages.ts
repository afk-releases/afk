import { makeHeldMessages } from "../held-messages";
import { connection } from "./connection";

/** `makeHeldMessages` over the platform's one connection, built once in a bundle (AFK-13833). Only the store's bindings import it. */
export const heldMessagesArea = makeHeldMessages(connection.db);

export const { resetHeldTries, holdMessage, untoldHeldOf, claimHeld, untellHeld, untellUnheardHeld, refuseHeld, sessionsHolding, carryHeld, heldTryFailed } = heldMessagesArea;
