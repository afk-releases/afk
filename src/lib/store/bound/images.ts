import { makeImages } from "../images";
import { connection } from "./connection";

/** `makeImages` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const imagesArea = makeImages(connection.db);

export const {
  startImageBuild,
  finishImageBuild,
  getImage,
  imageOfInputs,
  newestImage,
  imageAttempts,
  latestImage,
  listImages,
  listBuiltImages,
  deleteImages,
  interruptImageBuilds,
} = imagesArea;
