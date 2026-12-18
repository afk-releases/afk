import { makeConnections } from "../connections";
import { connection } from "./connection";

/** `makeConnections` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const connectionsArea = makeConnections(connection.db);

export const {
  listClientConnections,
  listAllConnections,
  getConnection,
  listUses,
  listReadUses,
  listConnections,
  putConnection,
  renameConnection,
  deleteConnection,
  putUse,
  seedConnection,
  getUse,
  listUseIdsAddedBy,
  deleteUse,
  deleteOwnUse,
  deliverUseOf,
  writeDeliverUses,
  connectionCredentialRefs,
  repointConnectionCredential,
  setIssuesSeenAt,
  setHostKey,
  listLandUses,
  publishUseOf,
  listUnclaimed,
  getUnclaimed,
  giveConnection,
  putMoved,
} = connectionsArea;
