import { makeOpsReference } from "../ops-reference";
import { connection } from "./connection";

/** `makeOpsReference` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const opsReferenceArea = makeOpsReference(connection.db);

export const { listOpsReferences, getOpsReferenceRead, stampOpsReferenceRead, unstampOpsReferenceRead } = opsReferenceArea;
