import { makeVerifyPasses } from "../verify-passes";
import { connection } from "./connection";

/** `makeVerifyPasses` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const verifyPassesArea = makeVerifyPasses(connection.db);

export const {
  passesOn,
} = verifyPassesArea;
