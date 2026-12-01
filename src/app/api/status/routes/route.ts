import { NextResponse } from "next/server";
import { readRouteReadings } from "@/lib/route-readings-read";

export const dynamic = "force-dynamic";

/**
 * Route timings over a window (AFK-1745): each route's requests, p50, p95,
 * 5xx count, statements (every timed request's, AFK-2133) and bytes
 * (`readRoute`'s), every install together and install by
 * install, past each server's warm-up (AFK-1805), the warm-up apart, Next's
 * link prefetches apart (AFK-2211), software's requests apart (AFK-2470), and
 * what the check holds standing, and the server's stalls beside them
 * (AFK-2295). `from` and `to` are instants
 * (a day back to now by default), `route` and `method` narrow it to one.
 * What AFK-1752's measured gate reads of a place; an Admin at All clients'
 * alone, as `/api/status/clocks` is.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  for (const at of ["from", "to"]) {
    const v = q.get(at);
    if (v && Number.isNaN(Date.parse(v))) return NextResponse.json({ error: `${at} is not an instant: ${v}` }, { status: 400 });
  }
  return NextResponse.json(
    await readRouteReadings({ from: q.get("from"), to: q.get("to"), route: q.get("route"), method: q.get("method") }),
  );
}
