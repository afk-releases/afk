import { makeHandOns } from "../hand-ons";
import { connection } from "./connection";

/** `makeHandOns` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const handOnsArea = makeHandOns(connection.db);

export const {
  handOnFloor,
  startHandOnFloor,
  moveHandOnFloor,
  dropHandOnFloor,
  untoldHandOns,
  settledHistoryUpTo,
  uncoveredHandOns,
  claimHandOns,
  unclaimHandOns,
} = handOnsArea;
