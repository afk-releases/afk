import { makeRecordReleases } from "../record-releases";
import { connection } from "./connection";

/** `makeRecordReleases` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const recordReleasesArea = makeRecordReleases(connection.db);

export const {
  getRecordRelease,
  openRecordRelease,
  closeRecordRelease,
  openReleaseOf,
  lastReleaseOf,
  listRecordReleases,
} = recordReleasesArea;
