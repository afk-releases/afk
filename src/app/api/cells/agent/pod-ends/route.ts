import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import { agentCell } from "@/lib/cells/http";
import { podEnds } from "@/lib/cells/session-report";
import { recordPodEnds } from "@/lib/cells/sessions";

export const dynamic = "force-dynamic";

/**
 * A cell agent's session pods' ends (AFK-2624), sent the moment its watch
 * sees them rather than at its next poll, which the hub may hold 25 s: a
 * session moved is revived now. Answered with the keys taken, which the
 * agent stops sending.
 */
export async function POST(req: Request) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const { ends } = podEnds(read.json ?? {});
  return NextResponse.json({ taken: await recordPodEnds(who.cellId, ends) });
}
