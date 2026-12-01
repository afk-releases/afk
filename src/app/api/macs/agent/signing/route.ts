import { NextResponse } from "next/server";
import { agentMac, body, refused } from "@/lib/mac-service/http";
import { signingMaterial } from "@/lib/mac-service/signing";

export const dynamic = "force-dynamic";

/**
 * A running job's signing material, once, to the Mac running it (AFK-645):
 * the identity it imports into a keychain of the job's own and deletes when
 * the job ends. Never logged, never kept on afk's side.
 */
export async function POST(req: Request) {
  const who = await agentMac(req);
  if (who instanceof NextResponse) return who;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  if (typeof b.jobId !== "string") return refused(400, "a jobId is needed");
  try {
    return NextResponse.json(await signingMaterial(who.macId, b.jobId), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return refused(409, (e as Error).message);
  }
}
