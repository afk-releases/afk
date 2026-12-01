import { makePlaceNexts } from "../place-next";
import { connection } from "./connection";

/** `makePlaceNexts` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const placeNextsArea = makePlaceNexts(connection.db);

export const {
  getPlaceNext,
  currentPlaceNext,
  lastDrawnPlaceNext,
  hasPlacedPlaceNext,
  listOpenPlaceNextsIn,
  placeNextsListing,
  requestPlaceNext,
  reaskPlaceNext,
  preparePlaceNext,
  redirectPlaceNext,
  settlePlaceNext,
} = placeNextsArea;
