import { makeTranscriptReview } from "../transcript-review";
import { connection } from "./connection";

/** `makeTranscriptReview` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const transcriptReviewArea = makeTranscriptReview(connection.db);

export const {
  getTranscriptReviewState,
  startTranscriptReview,
  setTranscriptSamplePct,
  transcriptStretches,
  firstSessionOfJobAt,
  clientTranscriptStretches,
  lastClientSkipAt,
  recordClientSkips,
  recordTranscriptPicks,
  pendingTranscriptPicks,
  listTranscriptPicks,
  getTranscriptPick,
  markTranscriptPicksWoken,
  recordTranscriptReview,
  transcriptReviewTally,
} = transcriptReviewArea;
