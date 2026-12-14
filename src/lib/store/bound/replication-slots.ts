import { makeReplicationSlots } from "../replication-slots";
import { connection } from "./connection";

/** `makeReplicationSlots` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const replicationSlotsArea = makeReplicationSlots(connection.db);

export const { replicaSlots } = replicationSlotsArea;
