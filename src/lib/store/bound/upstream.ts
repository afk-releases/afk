import { makeUpstream } from "../upstream";
import { connection } from "./connection";

/** `makeUpstream` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const upstreamArea = makeUpstream(connection.db);

export const { addIssueReplies, askedOfTeamCounts, issueRepliesFor, lastTeamReplyAt, linkedIssueCounts, lockProductForFiling, agreementPausedAt, setAgreementPaused, wikiPageByTitle, putWikiPage } = upstreamArea;
