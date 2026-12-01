import { makeGrants } from "../grants";
import { connection } from "./connection";

/** `makeGrants` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const grantsArea = makeGrants(connection.db);

export const {
  grantHistoryRoles,
} = grantsArea;
