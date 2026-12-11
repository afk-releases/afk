import { makeInboxAssignments } from "../inbox-assignments";
import { connection } from "./connection";

/** `makeInboxAssignments` over the platform's one connection, built once in a bundle (AFK-5228). Only the store's bindings import it. */
export const inboxAssignmentsArea = makeInboxAssignments(connection.db);

export const { listInboxAssignments, getInboxAssignment, assignInboxItem, pruneInboxAssignments } = inboxAssignmentsArea;
