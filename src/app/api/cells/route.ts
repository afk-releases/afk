import { NextResponse } from "next/server";
import { cellsView } from "@/lib/cells/coordinator";
import { onHub } from "@/lib/hub";
import { readRoute } from "@/lib/read-memo";
import { currentQueueStatus } from "@/lib/ready-sweep";
import { readFullCopyLines } from "@/lib/environments/full-copy-lines";

export const dynamic = "force-dynamic";

/** The cells joined to this hub, as the Cells card on Settings shows them (AFK-811), and each live full copy of afk (AFK-3161). */
export const GET = readRoute(async () => {
  // `hub` says whether cells can join here at all: only a hub has a door.
  return NextResponse.json({ hub: onHub(), ...(await cellsView(await currentQueueStatus())), fullCopies: await readFullCopyLines() });
});
