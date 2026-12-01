import { makeHomeFiles } from "../home-files";
import { connection } from "./connection";
import { retentionArea } from "./retention";

/** `makeHomeFiles` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const homeFilesArea = makeHomeFiles(connection.db, retentionArea);

export const { homeFileRows } = homeFilesArea;
