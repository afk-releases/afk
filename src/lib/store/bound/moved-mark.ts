import { makeMovedMark } from "../moved-mark";
import { connection } from "./connection";

/** `makeMovedMark` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const movedMarkArea = makeMovedMark(connection.db);

export const {
  movedMark,
  writeMovedMark,
  currentWalLsn,
  walFileOf,
  walArchived,
  sessionsLiveAtStop,
  linkCodesWaiting,
} = movedMarkArea;
