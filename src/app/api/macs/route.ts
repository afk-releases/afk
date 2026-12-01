import { NextResponse } from "next/server";
import { poolView } from "@/lib/mac-service/coordinator";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/** The Mac pool as the Macs card on Settings shows it (AFK-646). */
export const GET = readRoute(async () => {
  return NextResponse.json(await poolView());
});
