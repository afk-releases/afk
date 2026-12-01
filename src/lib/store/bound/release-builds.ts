import { makeReleaseBuilds } from "../release-builds";
import { connection } from "./connection";

/** `makeReleaseBuilds` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const releaseBuildsArea = makeReleaseBuilds(connection.db);

export const {
  startReleaseBuild,
  finishReleaseBuild,
  prepareReleaseBuild,
  dropReleaseBuilds,
  getReleaseBuild,
  releaseBuildOf,
  releaseAttempts,
  listReleaseBuilds,
  buildsSinceBuilt,
  dropPlanRows,
  trainBuilds,
  builtInCell,
  preparedReleaseBuilds,
  releaseBuildLines,
  releaseBuildLinesStamp,
  releaseBuildsBuilding,
  installStandIn,
} = releaseBuildsArea;
