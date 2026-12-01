import { makeMemory } from "../memory";
import { connection } from "./connection";

/** `makeMemory` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const memoryArea = makeMemory(connection.db);

export const {
  listMemoryFiles,
  memoryFilesSince,
  applyMemoryChanges,
  importMemoryOnce,
} = memoryArea;
