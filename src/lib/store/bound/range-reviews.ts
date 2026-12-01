import { makeRangeReviews } from "../range-reviews";
import { connection } from "./connection";

/** `makeRangeReviews` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const rangeReviewsArea = makeRangeReviews(connection.db);

export const {
  createRangeReview,
  createRangeReviewUnlessAsked,
  getRangeReview,
  rangeReviewOfSession,
  rangeReviewsFor,
  reviewEnding,
  rangeReviewsIn,
  startRangeReviewRow,
  requeueRangeReview,
  noteRangeReviewStartFailure,
  endRangeReview,
  rangeHolds,
  holdsOfFixes,
  failedReviewsWithFixes,
  rangeReviewsFixed,
  markRangeReviewFixedTold,
  setRangeReviewFixes,
} = rangeReviewsArea;
