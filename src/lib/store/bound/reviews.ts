import { makeReviews } from "../reviews";
import { connection } from "./connection";
import { sessionsArea } from "./sessions";

/** `makeReviews` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const reviewsArea = makeReviews(connection.db, sessionsArea);

export const {
  listWorkToReview,
  markWorkReviewed,
  restoreWorkReviewed,
  workReviewTally,
} = reviewsArea;
