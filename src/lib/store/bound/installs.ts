import { makeInstalls } from "../installs";
import { connection } from "./connection";

/** `makeInstalls` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const installsArea = makeInstalls(connection.db);

export const {
  recordInstall,
  listInstalls,
} = installsArea;
