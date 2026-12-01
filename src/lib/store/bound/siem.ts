import { makeSiem } from "../siem";
import { connection } from "./connection";

/** `makeSiem` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const siemArea = makeSiem(connection.db);

export const {
  queueSiemRecord,
  unroutedSiem,
  routeSiem,
  pendingSiem,
  sentSiem,
  clearSiemSink,
  siemBacklog,
  siemEvents,
  siemSessions,
  siemProductClients,
  siemClientCount,
} = siemArea;
