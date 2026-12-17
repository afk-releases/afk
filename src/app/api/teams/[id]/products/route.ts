import { NextResponse } from "next/server";
import { notAPersonRefusal } from "@/lib/person-only";
import { sightFrom } from "@/lib/sight-header";
import { tieTeamProducts } from "@/lib/store/bound/teams";
import { bodyOf, readIds, refusedAnswer } from "@/lib/team-input";
import { writtenRecord } from "@/lib/teams";

export const dynamic = "force-dynamic";

const NOT_FOUND = () => NextResponse.json({ error: "not found" }, { status: 404 });

/**
 * Tie unmanaged products to a team (AFK-14294): an Admin of its client's
 * act, as the gate holds it. Each product named moves onto this team from
 * the one it ran under, so every unmanaged product keeps a team.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Changing the products a team runs");
  if (refused) return refused;
  const { id } = await params;
  try {
    const team = await tieTeamProducts(id, readIds((await bodyOf(req)).productIds, "The products a team runs"));
    if (!team) return NOT_FOUND();
    return NextResponse.json({ team: await writtenRecord(team, sightFrom(req)) });
  } catch (e) {
    return refusedAnswer(e);
  }
}
