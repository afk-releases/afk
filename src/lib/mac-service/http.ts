import { NextResponse } from "next/server";
import { sessionWithRunnerToken } from "../store/bound/sessions";
import { hashToken, personFrom } from "../sign-in";
import { agentOf, bearer, refused } from "../dial-out/guard";
import { isMachine } from "../dial-out/machine";
import { macInPool } from "./joining";

/**
 * What the Mac service's routes share (AFK-646): who may call which.
 *
 * An agent's routes are reached only with its Mac's token, whoever the gate
 * let in: being on loopback says nothing about which Mac is calling. The
 * pool's own routes (drain, forget, a join code) are a person's, or this
 * Mac's: never a session's runner, never an agent. What a cell's routes
 * share too is `dial-out/guard.ts`.
 */

export { body, refused } from "../dial-out/guard";

/** The Mac the request's agent token is for, or a refusal. */
export async function agentMac(req: Request): Promise<{ macId: string } | NextResponse> {
  const macId = await agentOf(req, macInPool, "this needs a Mac's token from afk's pool");
  return typeof macId === "string" ? { macId } : macId;
}

/** Null where a person or this Mac is calling; a refusal for a runner or an agent. */
export function personOnly(req: Request): NextResponse | null {
  return isMachine(personFrom(req)) ? refused(403, "only afk's user changes the Mac pool") : null;
}

/** The origin the browser reached afk on, which a Mac joining is told to reach too. */
export function publicOrigin(req: Request): string {
  const url = new URL(req.url);
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host;
  const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(/:$/, "");
  return `${proto}://${host}`;
}

/**
 * The session a request's runner token names, whoever the gate took it for:
 * a session on this Mac reaches afk over loopback, which says nothing about
 * which session it is.
 */
export async function sessionOfRequest(req: Request): Promise<string | null> {
  const token = bearer(req);
  return token ? await sessionWithRunnerToken(hashToken(token)) : null;
}
