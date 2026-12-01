import { makeClickOpPlatforms } from "../click-op-platforms";
import { connection } from "./connection";

/** `makeClickOpPlatforms` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const clickOpPlatformsArea = makeClickOpPlatforms(connection.db);

export const { declaredPlatformsFor, declaredPlatformsOfClient, getDeclaredPlatform, putDeclaredPlatform, removeDeclaredPlatform, writeDeclaredPlatformIf, platformTellsOf, claimPlatformTell, unclaimPlatformTell } =
  clickOpPlatformsArea;
