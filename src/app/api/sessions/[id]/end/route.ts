import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { getSession } from "@/lib/store/bound/sessions";
import { isLiveStatus } from "@/lib/domain/sessions";
import { endEndedExploration } from "@/lib/explorations";
import { liveSessions } from "@/lib/live-sessions";
import { pressedByAPerson } from "@/lib/person-only";

type Params = { params: Promise<{ id: string }> };

/**
 * End a session by hand: the human gesture behind the End control in the
 * session chrome. The session leaves the bell and releases its todo, and its
 * CLI process is reaped so it also leaves the `ListAgents` its peers read.
 *
 * Not destructive, and deliberately not spelled as a delete: the transcript
 * and the recorded CLI session id both survive, so the composer below it
 * revives the same conversation.
 *
 * A session this instance no longer holds answers 200 rather than the 410 its
 * sibling `interrupt` route gives. Interrupt genuinely fails there — there is
 * no turn to stop — where this does not: every surface already reads such a
 * session as `ended`, which is exactly what was asked for. The one control
 * whose promise is that it always clears must not report failure to a race.
 *
 * An exploration whose process has stopped can still be in Open (AFK-2460):
 * a person wrote to it today, or it waits on you. End there writes the
 * person's End a live one would, which takes it out of Open.
 *
 * Any Member ends a session, a driver included, but only a person's End
 * holds a product manager's kick-off deck unattended (AFK-12520): a
 * driver's holds it only where a person answered a slide on it.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const live = liveSessions.get(id);
  if (live && isLiveStatus(live.status)) {
    await live.endByHand({ by: await actorFrom(req), byMachine: !pressedByAPerson(req) });
    return NextResponse.json({ ok: true, alreadyEnded: false });
  }
  const record = await getSession(id);
  if (record && (record.altitude === "product" || record.altitude === "client")) {
    const ended = await endEndedExploration(id, await actorFrom(req));
    return NextResponse.json({ ok: true, alreadyEnded: !ended });
  }
  if (!live) return NextResponse.json({ ok: true, alreadyEnded: true });
  await live.endByHand({ by: await actorFrom(req), byMachine: !pressedByAPerson(req) });
  return NextResponse.json({ ok: true, alreadyEnded: false });
}
