import { makeLandingFlags } from "../landing-flags";
import { connection } from "./connection";

/** `makeLandingFlags` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const landingFlagsArea = makeLandingFlags(connection.db);

export const {
  noteLandingFlags,
  openLandingFlags,
  openLandingFlagsOf,
  decideLandingFlag,
  testShapeSection,
  clearLandingFlags,
  claimLandingFlags,
  unclaimLandingFlags,
  pruneLandingFlags,
  acceptedTargetsLines,
} = landingFlagsArea;
