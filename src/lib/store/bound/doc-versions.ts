import { makeDocVersions } from "../doc-versions";
import { connection } from "./connection";

/** `makeDocVersions` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const docVersionsArea = makeDocVersions(connection.db);

export const {
  listDocVersions,
  listTodoVersions,
  listProductVersions,
  getDocVersion,
  docVersionAt,
  latestDocVersion,
  purgeDocVersions,
  sourceCandidates,
  artefactSourcesOf,
  artefactPlaceOf,
} = docVersionsArea;
