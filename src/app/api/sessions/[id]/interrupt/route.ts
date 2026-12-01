import { NextResponse } from "next/server";
import { liveSessions } from "@/lib/live-sessions";
import { livePresence } from "@/lib/live-presence";
import { actorFrom } from "@/lib/actor";

type Params = { params: Promise<{ id: string }> };

export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const live = liveSessions.get(id);
  if (!live) return NextResponse.json({ error: "session not live" }, { status: 410 });
  // Before the interrupt, which ends the turn whose rest would otherwise
  // settle the deck (AFK-448).
  await livePresence.userJoined(id, (await actorFrom(req))?.id ?? null);
  await live.interrupt();
  return NextResponse.json({ ok: true });
}
