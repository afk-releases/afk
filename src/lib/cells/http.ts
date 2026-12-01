import { NextResponse } from "next/server";
import { personFrom } from "../sign-in";
import { agentOf, refused } from "../dial-out/guard";
import { isMachine } from "../dial-out/machine";
import { cellInPool } from "./joining";

/**
 * Who may call cells' routes (AFK-811). An agent's routes are reached only
 * with its cell's token; the cells' own (a join token, forgetting one) are a
 * person's, never a session's runner, a Mac's agent or a cell's.
 */

export { body, refused } from "../dial-out/guard";

/** The cell the request's agent token is for, or a refusal. */
export async function agentCell(req: Request): Promise<{ cellId: string } | NextResponse> {
  const cellId = await agentOf(req, cellInPool, "this needs a cell's token from this hub");
  return typeof cellId === "string" ? { cellId } : cellId;
}

/** Null where a person (or, on a Mac, loopback) is calling; a refusal for any machine. */
export function personOnly(req: Request): NextResponse | null {
  return isMachine(personFrom(req)) ? refused(403, "only afk's user changes the cells") : null;
}
