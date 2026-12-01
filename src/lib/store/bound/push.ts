import { makePush } from "../push";
import { connection } from "./connection";

/** `makePush` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const pushArea = makePush(connection.db);

export const {
  listPushDevices,
  savePushDevice,
  deletePushDevice,
} = pushArea;
