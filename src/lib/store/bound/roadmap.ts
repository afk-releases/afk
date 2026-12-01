import { makeRoadmap } from "../roadmap";
import { connection } from "./connection";

/** `makeRoadmap` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const roadmapArea = makeRoadmap(connection.db);

export const {
  orderItems,
  listPlacements,
  placeRow,
  unplaceRow,
  markRowMovedBack,
  setRowIced,
  setUpkeepPosition,
  setMilestone,
  setRoadmapPosition,
  roadmapPositions,
  listMilestoneIds,
  roadmapMilestoneFacts,
  closureCounts,
  setUpkeepOrder,
  setUpkeepShare,
  setPace,
  explorationsAmong,
  orderEpics,
} = roadmapArea;
