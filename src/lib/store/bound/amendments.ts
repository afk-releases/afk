import { makeAmendments } from "../amendments";
import { connection } from "./connection";
import { relationshipsArea } from "./relationships";

/** `makeAmendments` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const amendmentsArea = makeAmendments(connection.db, relationshipsArea);

export const {
  getAmendment,
  pendingAmendmentFor,
  amendmentIdsFor,
  openFirstDraftFor,
  fileFirstDraftOnce,
  acceptedAmendmentFor,
  answeredAmendmentFor,
  listPendingAmendments,
  listPendingAmendmentsIn,
  amendedDocumentsOf,
  draftAmendment,
  supersedeAmendment,
  settleAmendment,
  markAmendmentHanded,
  markAmendmentUnhanded,
  listUntoldAmendments,
  markAmendmentTold,
  claimUntoldAmendments,
  unclaimAmendmentsTold,
  acceptAmendment,
  acceptAmendmentSet,
  settleAmendmentSet,
  markAmendmentSet,
  settleMovedRewrites,
  settleStaleEdits,
  acceptedVersionOf,
  writeNotice,
  undoNotice,
  markNoticeOpened,
  markAmendmentsOpened,
  listUnreadNotices,
  amendmentsByIds,
  replacedSince,
  licensingAmendments,
  spendAmendmentTool,
} = amendmentsArea;
