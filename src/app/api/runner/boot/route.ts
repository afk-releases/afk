import { NextResponse } from "next/server";
import { tradeBootTicket } from "@/lib/cells/pod-boot";
import { CELL_HEADER } from "@/lib/sign-in";
import { BOOT_TICKET_PREFIX } from "@/lib/runner-protocol";
import { RETRY_HEADER } from "@/lib/route-timings";

export const dynamic = "force-dynamic";

/**
 * A pod's runner trading its Sandbox's one-time ticket for its boot (AFK-639).
 * The ticket rides as its bearer, through its cell's agent, which says which
 * cell it is in {@link CELL_HEADER}; the boot is handed over once, and only
 * to the cell the session was sent to. While its session's gateway doesn't
 * yet carry its route (AFK-4498) the trade is held, then answered 503, which
 * the runner tries again: a ticket is spent only on a 200. The 503 carries
 * {@link RETRY_HEADER}, so route timings count it as no error (AFK-4982).
 */
export async function POST(req: Request) {
  const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!bearer.startsWith(BOOT_TICKET_PREFIX)) return NextResponse.json({ error: "a boot is traded for its ticket" }, { status: 401 });
  const traded = await tradeBootTicket(bearer, req.headers.get(CELL_HEADER));
  if ("refused" in traded) return NextResponse.json({ error: traded.refused }, { status: 401 });
  if ("held" in traded) return NextResponse.json({ error: traded.held }, { status: 503, headers: { [RETRY_HEADER]: "held" } });
  return NextResponse.json(traded.boot);
}
