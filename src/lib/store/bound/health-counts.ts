import { makeHealthCounts } from "../health-counts";
import { connection } from "./connection";

/** `makeHealthCounts` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const healthCountsArea = makeHealthCounts(connection.db);

export const {
  landingsEndedIn,
  deliveriesFinishedIn,
  gatewayRefusedIn,
  storeAnswers,
} = healthCountsArea;
