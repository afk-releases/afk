import { makeByEye } from "../by-eye";
import { connection } from "./connection";

/** `makeByEye` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const byEyeArea = makeByEye(connection.db);

export const {
  putByEyeCheck,
  getByEyeCheck,
  waitingByEyeCheck,
  waitingByEyeChecks,
  byEyeChecksOf,
  byEyeBefore,
  askByEyeSetUp,
  markByEyeSetUp,
  byEyeSetUpTurnEnd,
  settleByEyeCheck,
  byEyeSweeps,
  markByEyeSwept,
} = byEyeArea;
