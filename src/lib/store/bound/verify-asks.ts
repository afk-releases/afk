import { makeVerifyAsks } from "../verify-asks";
import { connection } from "./connection";

/** `makeVerifyAsks` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const verifyAsksArea = makeVerifyAsks(connection.db);

export const { recordVerifyAsk, verifyAsksOf, verifyAsksBetween } = verifyAsksArea;
