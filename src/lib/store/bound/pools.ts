import { makePools } from "../pools";
import { connection } from "./connection";

/** `makePools` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const poolsArea = makePools(connection.db);

export const {
  listPoolMembers,
  listPoolWeekRows,
  setPool,
} = poolsArea;
