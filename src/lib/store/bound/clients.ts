import { makeClients } from "../clients";
import { connection } from "./connection";
import { identityArea } from "./identity";

/** `makeClients` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const clientsArea = makeClients(connection.db, identityArea);

export const {
  listClients,
  getClient,
  createClient,
  updateClient,
  todoPrefixForClient,
} = clientsArea;
