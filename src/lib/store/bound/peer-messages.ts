import { makePeerMessages } from "../peer-messages";
import { connection } from "./connection";

/** `makePeerMessages` over the platform's one connection, built once in a bundle (AFK-7385). Only the store's bindings import it. */
export const peerMessagesArea = makePeerMessages(connection.db);

export const { recordPeerSend, sentSince, claimSavedPeerMessages, unclaimSavedPeerMessage, savedPeerMessagesFor } = peerMessagesArea;
