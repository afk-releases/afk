import { NextResponse } from "next/server";
import { body, refused, sessionOfRequest } from "@/lib/mac-service/http";
import { heldOverHttp } from "@/lib/mac-service/held-acts";
import { onTill, type TillOp } from "@/lib/mac-service/tills";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const OPS: TillOp[] = ["launch", "terminate", "apps"];

/**
 * Launch or terminate an app on one of the session's leased tills, or list
 * what is installed (AFK-645), as the `till` tool does, for a script:
 * `{"op": "launch", "bundleId": "com.example.app"}`. Held as an act past
 * `HTTP_HOLD_MS` (AFK-8135, `held-acts.ts`).
 */
export async function POST(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  if (!OPS.includes(b.op as TillOp)) return refused(400, `op is ${OPS.join(", ")}`);
  const r = { lease: id, op: b.op as TillOp, bundleId: typeof b.bundleId === "string" ? b.bundleId : undefined };
  return heldOverHttp(req, sessionId, `${r.op} on ${id}`, () => onTill(sessionId, r));
}
