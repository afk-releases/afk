import { NextResponse } from "next/server";
import { clockStatus } from "@/lib/clock";

export const dynamic = "force-dynamic";

/**
 * The background clocks this server runs (AFK-1102): each one's name, when
 * it started, whether a tick is running, when it last ran, how long that
 * took, its last error and when it is next due. Read on its own rather than
 * on the chrome's poll (AFK-723), since nothing shows it yet; an Admin at All
 * clients' alone. They live in the leading process, so a hub's standby lists
 * none.
 */
export function GET() {
  return NextResponse.json({ clocks: clockStatus() });
}
