import { makeProofSessionRecords } from "../proof-session-records";
import { connection } from "./connection";

/** `makeProofSessionRecords` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const proofSessionRecordsArea = makeProofSessionRecords(connection.db);

export const { listProofSessionPressesOf, listSettingWritesPressedBy } = proofSessionRecordsArea;
