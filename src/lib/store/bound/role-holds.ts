import { makeRoleHolds } from "../role-holds";
import { connection } from "./connection";

/** `makeRoleHolds` over the platform's one connection, built once in a bundle (AFK-11121). Only the store's bindings import it. */
export const roleHoldsArea = makeRoleHolds(connection.db);

export const { storeRoleHold, openRoleHolds, getRoleHold, dropRoleHold, fireRoleHold, claimQuestionHolds, unclaimQuestionHolds } = roleHoldsArea;
