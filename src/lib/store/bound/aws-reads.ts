import { makeAwsReads } from "../aws-reads";
import { connection } from "./connection";

/** `makeAwsReads` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const awsReadsArea = makeAwsReads(connection.db);

export const { startAwsRequest, endAwsRequest } = awsReadsArea;
