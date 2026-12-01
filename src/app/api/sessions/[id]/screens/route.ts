import { NextResponse } from "next/server";
import { listScreens } from "@/lib/screens";
import { screenRefusal } from "@/lib/click-op-driver";
import { personFrom, personIdOf } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A session's screens (AFK-613): its browser once Chrome is up, with its
 * pages, what the session last did there and whether the user has control.
 * None for a session that has not opened its browser, or has ended. The
 * strip polls this while the session is live; the pictures themselves come
 * over the `/screen` websocket, only while someone is watching.
 */
export async function GET(req: Request, { params }: Params) {
  const { id } = await params;
  // A click op driver's screens are its approver's alone while its run is live (AFK-10221).
  const refused = await screenRefusal(id, personIdOf(personFrom(req)));
  if (refused) return NextResponse.json({ error: refused }, { status: 403 });
  return NextResponse.json({ screens: await listScreens(id) });
}
