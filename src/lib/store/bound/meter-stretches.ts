import { makeMeterStretches } from "../meter-stretches";
import { connection } from "./connection";

/** `makeMeterStretches` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const meterStretchesArea = makeMeterStretches(connection.db);

export const { meterStretches, meterHolders } = meterStretchesArea;
