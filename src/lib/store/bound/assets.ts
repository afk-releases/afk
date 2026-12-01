import { makeAssets } from "../assets";
import { connection } from "./connection";
import { identityArea } from "./identity";

/** `makeAssets` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const assetsArea = makeAssets(connection.db, identityArea);

export const {
  addAsset,
  getAsset,
  getAssetMeta,
  assetOwner,
  listAssetsFor,
  slidesWithAssets,
} = assetsArea;
