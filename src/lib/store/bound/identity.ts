import { makeIdentity } from "../identity";
import { connection } from "./connection";

/** `makeIdentity` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const identityArea = makeIdentity(connection.db);

// Withheld, for the wrapper `todo-writes.ts` or the store alone: seedRefCounter, prefixAt, lookup. A binding reaches them on `identityArea`.

export const {
  allocateRef,
  nextRefNumber,
  knownTodoPrefixes,
  uuidFor,
} = identityArea;
