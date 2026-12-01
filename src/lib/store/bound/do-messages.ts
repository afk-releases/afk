import { makeDoMessages } from "../do-messages";
import { connection } from "./connection";

/** `makeDoMessages` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const doMessagesArea = makeDoMessages(connection.db);

export const {
  saveDoMessage,
  untoldDoMessagesFor,
  markDoMessageTold,
  markDoMessageUntold,
  untellUnheardDoMessages,
  unheardDoMessagesOf,
  untoldDoMessageSenders,
  todosWithUntoldDoMessages,
  saveRoleWords,
  restoreRoleWords,
  claimRoleWords,
  unclaimRoleWords,
  deleteRoleWords,
  roleWordsDue,
} = doMessagesArea;
