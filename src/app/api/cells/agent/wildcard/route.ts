import { NextResponse } from "next/server";
import { cellWildcard } from "@/lib/cells/coordinator";
import { agentCell, refused } from "@/lib/cells/http";

export const dynamic = "force-dynamic";

/**
 * The asking cell's own wildcard certificate and key (AFK-813), which the
 * hub's cert-manager issues for a cell outside its cluster. 404 where the hub
 * names none for it, or it isn't issued yet.
 */
export async function POST(req: Request) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  try {
    const wildcard = await cellWildcard(who.cellId);
    return wildcard ? NextResponse.json(wildcard) : refused(404, "this hub issues no wildcard for this cell");
  } catch (e) {
    return refused(502, (e as Error).message);
  }
}
