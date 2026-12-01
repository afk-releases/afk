import { makeRelationships } from "../relationships";
import { connection } from "./connection";

/** `makeRelationships` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const relationshipsArea = makeRelationships(connection.db);

// Withheld, for the wrapper `todo-writes.ts` or the store alone: relationshipWritesRefusal, applyRelationshipWrites. A binding reaches them on `relationshipsArea`.

export const {
  relationshipsOf,
  relationshipsAmong,
  relationshipByKey,
  relationshipById,
  watchedRelationships,
  setRelationshipWatch,
  forgetReleaseWake,
  recordReleaseRead,
} = relationshipsArea;
