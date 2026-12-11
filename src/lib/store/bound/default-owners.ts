import { makeDefaultOwners } from "../default-owners";
import { connection } from "./connection";

/** `makeDefaultOwners` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const defaultOwnersArea = makeDefaultOwners(connection.db);

export const {
  defaultOwnerOf,
  filingOwnerOf,
  writeDefaultOwner,
  moveUnowned,
  unownedCounts,
} = defaultOwnersArea;
