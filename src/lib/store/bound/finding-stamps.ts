import { makeFindingStamps } from "../findings";
import { connection } from "./connection";

/** `makeFindingStamps` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const findingStampsArea = makeFindingStamps(connection.db);

export const { unclaimFindingStamp } = findingStampsArea;
