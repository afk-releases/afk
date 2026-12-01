import { NextResponse } from "next/server";
import { openRoomWaits } from "@/lib/store/bound/sessions";
import { readRoute } from "@/lib/read-memo";
import { SIGHT_HEADER, sightFrom } from "@/lib/access";
import { scopeOfSession } from "@/lib/scope-of";
import { may, seesAll } from "@/lib/sight";
import { personFrom } from "@/lib/sign-in";
import { isStagingHub } from "@/lib/gateway/environment-driver";

export const dynamic = "force-dynamic";

/** The longest window asked: a round's test runs for minutes, so anything longer is no test's. */
const WINDOW_MOST_MS = 6 * 60 * 60_000;

/**
 * What of a test's own work waited for room in this board's cell
 * (AFK-8193): the sessions made from `since` to `until` whose wait for room
 * or a node was still open at `until` (`openRoomWaits`). A round's replay
 * on a staging place asks it once its test failed, as `.afk/journeys.yaml`'s
 * `room_waits:` declares, through the place's driver, and a wait it names
 * ends the attempt lost rather than refusing the candidate. Each wait is a
 * session's id and when it began, of the sessions the reader may read.
 *
 * That replay is the only driver that asks (AFK-9138), so a driver anywhere
 * but a staging hub, which holds no client data, is refused: a driver's
 * sight is a Member's at All clients, so cutting by it would hold it to
 * nothing. Wherever the proxy sent a sight, the list is cut by it.
 */
export const GET = readRoute(async (req: Request) => {
  const url = new URL(req.url);
  const since = Date.parse(url.searchParams.get("since") ?? "");
  const until = Date.parse(url.searchParams.get("until") ?? "");
  if (!Number.isFinite(since) || !Number.isFinite(until) || until < since || until - since > WINDOW_MOST_MS) {
    return NextResponse.json({ error: "since= and until= are ISO times, until no earlier than since and at most 6 hours after it" }, { status: 400 });
  }
  if (personFrom(req)?.startsWith("driver:") && !isStagingHub()) {
    return NextResponse.json({ error: "an environment's driver reads room waits on a staging hub alone" }, { status: 403 });
  }
  const sight = sightFrom(req);
  // A role at All clients reads every session, so only a narrower sight costs a scope read per wait.
  const cut = req.headers.has(SIGHT_HEADER) && !seesAll(sight);
  const waits: { session: string; since: string }[] = [];
  for (const w of await openRoomWaits(new Date(since).toISOString(), new Date(until).toISOString())) {
    if (cut) {
      const scope = await scopeOfSession(w.sessionId);
      if (scope === null || !may(sight, "read", scope)) continue;
    }
    waits.push({ session: w.sessionId, since: w.since });
  }
  return NextResponse.json({ waits });
});
