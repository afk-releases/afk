import { makeArtefactReviews } from "../artefact-reviews";
import { connection } from "./connection";

/** `makeArtefactReviews` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const artefactReviewsArea = makeArtefactReviews(connection.db);

export const {
  keepArtefactDiagrams,
  sendForReview,
  listLiveArtefactShares,
  getArtefactShare,
  revokeArtefactShare,
  latestArtefactReview,
  getArtefactDiagram,
  artefactDiagramHashes,
} = artefactReviewsArea;
