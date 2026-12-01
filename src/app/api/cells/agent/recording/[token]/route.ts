import { NextResponse } from "next/server";
import { agentCell } from "@/lib/cells/http";
import { receiveRecording } from "@/lib/cells/recording";

export const dynamic = "force-dynamic";

/**
 * A record run's files, from the cell it ran in (AFK-3519): the bundle its
 * pod handed the cell's agent, streamed on under the token the hub minted
 * for that run in that cell alone, once. The hub keeps it within its cap and
 * unpacks only plain files, inside that run's own directory.
 */
export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const { token } = await ctx.params;
  const r = await receiveRecording(who.cellId, token, req.body);
  return NextResponse.json(r.status === 200 ? { ok: true, kept: r.text } : { error: r.text }, { status: r.status });
}
