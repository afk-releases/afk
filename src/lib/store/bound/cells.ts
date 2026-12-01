import { makeCells } from "../cells";
import { connection } from "./connection";

/** `makeCells` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const cellsArea = makeCells(connection.db);

export const {
  getCell,
  listCells,
  addCell,
  nameCellWildcardDomain,
  cellWildcardDomain,
  cellsNamingWildcardDomain,
  reportCell,
  touchCell,
  forgetCell,
  clientsOfCell,
  productsServedBy,
  releaseFromCell,
  unreleaseFromCell,
  releasedFromCell,
  personStartsInCell,
  getLocalCell,
  ensureLocalCell,
  setCellBudget,
  setCellPause,
  pauseJoinedCell,
  cellShares,
  setCellShare,
  allClients,
  everyCellShare,
  clientsWithCells,
} = cellsArea;
