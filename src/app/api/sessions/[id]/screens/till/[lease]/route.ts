import { NextResponse } from "next/server";
import { getMacJob } from "@/lib/store/bound/macs";
import { tillStill } from "@/lib/mac-service/tills";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; lease: string }> };

/**
 * One of a session's tills, now (AFK-645): the still its screens show,
 * taken through the Mac the till is paired with and shared by every viewer
 * for a couple of seconds.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id, lease } = await params;
  const job = await getMacJob(lease);
  if (!job || job.kind !== "till" || job.sessionId !== id || job.state !== "leased") return NextResponse.json({ error: "no such till lease is up" }, { status: 404 });
  try {
    const still = await tillStill(job);
    return new Response(new Uint8Array(still.png), { headers: { "content-type": "image/png", "cache-control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 502 });
  }
}
