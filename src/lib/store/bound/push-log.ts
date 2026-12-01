import { makePushLog } from "../push-log";
import { connection } from "./connection";

/** `makePushLog` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const pushLogArea = makePushLog(connection.db);

export const {
  recordPush,
  listPushLog,
} = pushLogArea;
