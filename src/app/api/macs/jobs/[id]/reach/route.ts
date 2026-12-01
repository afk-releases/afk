import { NextResponse } from "next/server";
import { body, refused, sessionOfRequest } from "@/lib/mac-service/http";
import { heldOverHttp } from "@/lib/mac-service/held-acts";
import { reachFromLease } from "@/lib/mac-service/session-jobs";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Let one of the session's simulator leases (by its job or its udid) reach
 * a port on the session's machine (AFK-896), `{"port": 5180}`: a server the
 * session runs, wherever the lease's Mac is. The answer's `url` is on the
 * lease's Mac's loopback, which its simulator shares: hand it to the app,
 * as `IDB_<NAME>=<url> idb launch`. Held as an act past `HTTP_HOLD_MS`
 * (AFK-8135, `held-acts.ts`).
 */
export async function POST(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  return heldOverHttp(req, sessionId, `the reach from ${id} to port ${String(b.port)}`, () => reachFromLease(sessionId, id, b.port));
}
