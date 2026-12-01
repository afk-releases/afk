import { NextResponse } from "next/server";
import { body, refused, sessionOfRequest } from "@/lib/mac-service/http";
import { heldOverHttp } from "@/lib/mac-service/held-acts";
import { onSimulator, SIM_OPS, type SimOp, type SimOpRequest } from "@/lib/mac-service/sim-ops";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One operation on one of the session's leased simulators, by lease or udid
 * (AFK-996), as the `simulator` tool does, for a script with no `xcrun`:
 * `{"op": "openurl", "url": "…"}`, `{"op": "pbcopy", "text": "…"}`,
 * `{"op": "pbpaste"}`, `{"op": "add-root-cert", "certificate": <base64>}`,
 * `{"op": "privacy", "action": "grant", "service": "photos", "bundleId": "…"}`,
 * `{"op": "boot"}`, `{"op": "screenshot"}` (the PNG as base64; GET
 * `…/screenshot` answers it as an image). Held as an act past `HTTP_HOLD_MS`
 * (AFK-8135, `held-acts.ts`): a cold boot takes minutes.
 */
export async function POST(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  if (!SIM_OPS.includes(b.op as SimOp)) return refused(400, `op is ${SIM_OPS.join(", ")}`);
  const r: SimOpRequest = { op: b.op as SimOp };
  for (const key of ["url", "text", "certificate", "action", "service", "bundleId"] as const) {
    if (typeof b[key] === "string") (r as unknown as Record<string, string>)[key] = b[key] as string;
  }
  return heldOverHttp(req, sessionId, `${r.op} on ${id}`, () => onSimulator(sessionId, id, r));
}
