import { makeEgress } from "../egress";
import { connection } from "./connection";

/** `makeEgress` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const egressArea = makeEgress(connection.db);

export const {
  listEgressEntries,
  productsAllowing,
  getEgressEntry,
  putEgressEntry,
  removeEgressEntry,
  putOwnEgressEntry,
  removeOwnEgressEntry,
  listClientEgressEntries,
  getClientEgressEntry,
  putClientEgressEntry,
  removeClientEgressEntry,
  researchHostCounts,
  noteEgressSuggestion,
  getEgressSuggestion,
  listEgressSuggestions,
  markSuggestionsAsked,
  unmarkSuggestionsAsked,
  unmarkSuggestionsAskedAt,
  judgeEgressSuggestion,
  dismissEgressSuggestion,
} = egressArea;
