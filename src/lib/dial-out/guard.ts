import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "../capped-body";

/**
 * What the routes an agent dials in to share (AFK-1095): a cell's
 * (`cells/http.ts`) and a Mac's (`mac-service/http.ts`). An agent is let in
 * only by its own token, whoever the gate took the request for: being on
 * loopback says nothing about which machine is calling.
 */

export function refused(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status });
}

/**
 * The request's JSON object, read under `cap` (AFK-4077, `capped-body.ts`), or
 * the 413 to answer with. A body that isn't a JSON object reads as `{}`.
 */
export async function body(req: Request, cap = MACHINE_BODY_MAX): Promise<Record<string, unknown> | NextResponse> {
  const read = await jsonOrRefusal(req, cap);
  if (read instanceof NextResponse) return read;
  const b = read.json;
  return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
}

/** The request's bearer token, or null. */
export function bearer(req: Request): string | null {
  return /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
}

/** The peer the request's agent token is for, as `lookup` reads it, or a refusal saying what it needs. */
export async function agentOf(req: Request, lookup: (token: string) => Promise<string | null>, needs: string): Promise<string | NextResponse> {
  const token = bearer(req);
  const peer = token ? await lookup(token) : null;
  return peer ?? refused(401, needs);
}
