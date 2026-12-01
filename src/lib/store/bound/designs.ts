import { makeDesigns } from "../designs";
import { connection } from "./connection";
import { identityArea } from "./identity";

/** `makeDesigns` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const designsArea = makeDesigns(connection.db, identityArea);

export const {
  getDesign,
  designsDrawnBy,
  listDesignsFor,
  planDesignsOfSessions,
  latestDesignViews,
  publishDesign,
  getDesignVersion,
  listDesignVersions,
  getDesignFile,
  moveDesign,
  designManifestsOf,
  deleteDesign,
  createDesignShare,
  listLiveDesignShares,
  getDesignShare,
  revokeDesignShare,
  putDesignStills,
  getDesignStill,
  listDesignStills,
  putDesignPdf,
  getDesignPdf,
  hasDesignPdf,
  designVersionsWithoutPdf,
  searchDesigns,
} = designsArea;
