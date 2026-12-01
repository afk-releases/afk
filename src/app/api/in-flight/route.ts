import { NextResponse } from "next/server";
import { turnsInFlight } from "@/lib/in-flight";
import { liveSessions } from "@/lib/live-sessions";

export const dynamic = "force-dynamic";

/**
 * This instance's sessions mid-turn (AFK-912): what the lander of the afk
 * that restarts this one after a landing waits on. Never memoised, since a
 * stale "nothing in flight" is the one answer that costs a session its turn.
 */
export async function GET() {
  return NextResponse.json({ sessions: turnsInFlight(liveSessions.listLive()) });
}
