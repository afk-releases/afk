import { makeBoardFlags } from "../board-flags";
import { connection } from "./connection";

/** `makeBoardFlags` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const boardFlagsArea = makeBoardFlags(connection.db);

export const {
  boardCounts,
  noteBoardFlag,
  openBoardFlags,
  clearBoardFlags,
  claimBoardFlags,
  unclaimBoardFlags,
  pruneBoardFlags,
} = boardFlagsArea;
