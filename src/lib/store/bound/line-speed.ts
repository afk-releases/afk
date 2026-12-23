import { makeLineSpeed } from "../line-speed";
import { connection } from "./connection";

/** `makeLineSpeed` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const lineSpeedArea = makeLineSpeed(connection.db);

export const {
  landingWindows,
  landingRepoWindows,
  firstTimeWindows,
  checkRunWindows,
  scheduledMemoryWindows,
  apartRunWindows,
  landingFileWindows,
  placeWindows,
  testFileWindows,
  changedFileWindows,
  landedWindow,
  startToCloseWindows,
  partTodoWindows,
  partVerifications,
  partLandings,
  laneHours,
  landedShas,
  landerRows,
  installWindows,
  landingRunsFrom,
  newestWholeTimes,
} = lineSpeedArea;
