import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { sightFrom } from "@/lib/sight-header";
import { addTeamNote } from "@/lib/store/bound/teams";
import { bodyOf, readTeamNote, refusedAnswer } from "@/lib/team-input";
import { writtenRecord } from "@/lib/teams";

export const dynamic = "force-dynamic";

const NOT_FOUND = () => NextResponse.json({ error: "not found" }, { status: 404 });

/** Add a note on how a team works (AFK-14294): whoever steers at its client, or its holder whatever their role (`addressed`). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Adding a note to a team");
  if (refused) return refused;
  const { id } = await params;
  try {
    const team = await addTeamNote(id, readTeamNote((await bodyOf(req)).text), await actorFrom(req));
    if (!team) return NOT_FOUND();
    return NextResponse.json({ team: await writtenRecord(team, sightFrom(req)) }, { status: 201 });
  } catch (e) {
    return refusedAnswer(e);
  }
}
