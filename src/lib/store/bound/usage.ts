import { makeUsage } from "../usage";
import { connection } from "./connection";

/** `makeUsage` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const usageArea = makeUsage(connection.db);

export const {
  recordUsage,
  usageCounts,
  pageViews,
} = usageArea;
