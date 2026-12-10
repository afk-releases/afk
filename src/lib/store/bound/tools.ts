import { makeTools } from "../tools";
import { connection } from "./connection";

/** `makeTools` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const toolsArea = makeTools(connection.db);

export const {
  getDeclaredTool,
  listDeclaredTools,
  listAllDeclaredTools,
  putDeclaredTool,
  removeDeclaredTool,
  toolWrittenSince,
  putDeclaredToolUnwrittenSince,
  recordToolCall,
  finishToolCall,
  getToolCall,
  listToolCalls,
  interruptToolCalls,
} = toolsArea;
