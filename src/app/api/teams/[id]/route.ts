import { NextResponse } from "next/server";
import { guestTeamPress } from "@/lib/guest-acts";
import type { TeamPayload } from "@/lib/domain/teams";
import { notAPersonRefusal } from "@/lib/person-only";
import { readRoute } from "@/lib/read-memo";
import { sightFrom } from "@/lib/sight-header";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { getClient } from "@/lib/store/bound/clients";
import { getTeam, removeTeam, updateTeam } from "@/lib/store/bound/teams";
import { bodyOf, notesBefore, readTeamPatch, refusedAnswer } from "@/lib/team-input";
import { recordCut, recordPayload, writtenRecord } from "@/lib/teams";
import { nudgeClock } from "@/lib/clock";
import { TIDY_CLOCK } from "@/lib/requests/tidy-wake";
import { clearStalls } from "@/lib/requests/team-press";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const NOT_FOUND = () => NextResponse.json({ error: "not found" }, { status: 404 });

/**
 * A team's record (AFK-14294), on every nudge: read as its client's teams
 * are, remembered once for every reader and cut for each. It says what this
 * reader may do: edit it where they steer at the client or hold the team
 * (`addressed`), name its holder where they steer, and tie products to it
 * or remove it as an Admin. Its notes come a page at a time: the newest,
 * or those before the note `?before=` names.
 */
export const GET = readRoute(
  async (req: Request, { params }: Params) => {
    const team = await getTeam((await params).id);
    const client = team ? await getClient(team.clientId) : null;
    if (!team || !client) return NOT_FOUND();
    return NextResponse.json(await recordPayload(team, client, notesBefore(req)));
  },
  { memo: true, sight: (body: TeamPayload, sight, req) => recordCut(body, sight, personIdOf(personFrom(req))) },
);

/**
 * Change a team's name, people or next conversation's date: whoever steers
 * at its client, or its holder whatever their role (`addressed`, AFK-14291),
 * as the gate holds it. Its holder, products and removal are other routes'.
 */
export async function PATCH(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Changing a team");
  if (refused) return refused;
  const { id } = await params;
  try {
    const body = await bodyOf(req);
    // A Guest who holds it sets the next conversation, and nothing else of the record, which its answer carries none of (AFK-14304).
    const guest = await guestTeamPress(req, id, "record", body);
    if ("refused" in guest) return guest.refused;
    const patch = readTeamPatch(body);
    const team = await updateTeam(id, patch);
    if (!team) return NOT_FOUND();
    // A date within a day is tidied for now, not at the clock's next quarter hour (AFK-14298).
    if (patch.nextConversationAt) nudgeClock(TIDY_CLOCK);
    // A first conversation booked takes the never-met line away at once, not at the next daily check (AFK-14974).
    if (patch.nextConversationAt !== undefined) await clearStalls(id);
    return NextResponse.json(guest.asGuest ? { nextConversationAt: team.nextConversationAt } : { team: await writtenRecord(team, sightFrom(req)) });
  } catch (e) {
    return refusedAnswer(e);
  }
}

/** Remove a team, its people and notes: an Admin of its client's act alone, as the gate holds it, refused while it runs a product. */
export async function DELETE(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Removing a team");
  if (refused) return refused;
  const { id } = await params;
  try {
    return (await removeTeam(id)) ? NextResponse.json({ removed: id }) : NOT_FOUND();
  } catch (e) {
    return refusedAnswer(e);
  }
}
