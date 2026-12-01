import { makeBrowserFlags } from "../browser-flags";
import { connection } from "./connection";

/** `makeBrowserFlags` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const browserFlagsArea = makeBrowserFlags(connection.db);

export const {
  noteBrowserFlag,
  openBrowserFlags,
  clearBrowserFlags,
  claimBrowserFlags,
  unclaimBrowserFlags,
  pruneBrowserFlags,
} = browserFlagsArea;
