import { makeCellAgentPods } from "../cell-agent-pods";
import { connection } from "./connection";

/** `makeCellAgentPods` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const cellAgentPodsArea = makeCellAgentPods(connection.db);

export const { keepCellAgentPod, pruneCellAgentPods } = cellAgentPodsArea;
