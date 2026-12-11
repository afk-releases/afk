import { makeInboxPushes } from "../inbox-pushes";
import { connection } from "./connection";

/** `makeInboxPushes` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const inboxPushesArea = makeInboxPushes(connection.db);

export const {
  inboxReadsOf,
  inboxReadsOfKeys,
  markInboxSeenBy,
  markInboxOpenedBy,
  keepInboxSights,
  listInboxPushes,
  getInboxPush,
  recordInboxArrival,
  keepInboxStayRow,
  replaceInboxItem,
  openInboxStayRow,
  setInboxAppearance,
  markInboxOpened,
  recordInboxReturn,
  recordInboxGone,
  lastGoneInboxStay,
  rewriteInboxStayRow,
  getInboxStay,
  newestInboxStayOf,
  listInboxHistory,
  markInboxSeen,
  claimInboxPush,
  markInboxCleared,
  pruneInboxPushes,
} = inboxPushesArea;
