import { NextResponse } from "next/server";
import { notAPersonRefusal } from "@/lib/person-only";
import { sightFrom } from "@/lib/sight-header";
import { setTeamHolder, teamAt } from "@/lib/store/bound/teams";
import { bodyOf, readHolder, refusedAnswer } from "@/lib/team-input";
import { mayHold, writtenRecord } from "@/lib/teams";

export const dynamic = "force-dynamic";

/** Whether a holder may hold a team of this client: nobody, or someone with a role there or at one of its products. */
async function holderAllowed(clientId: string, holder: string | null): Promise<boolean> {
  return holder === null || (await mayHold(clientId, holder));
}

const NOT_FOUND = () => NextResponse.json({ error: "not found" }, { status: 404 });

/**
 * Name a team's holder, or nobody (AFK-14294): whoever steers at its
 * client, never under `addressed` (the Security standard's *Routes*), and
 * only someone who holds a role at the client or at one of its products.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Naming a team's holder");
  if (refused) return refused;
  const { id } = await params;
  const at = await teamAt(id);
  if (!at) return NOT_FOUND();
  try {
    const holder = readHolder((await bodyOf(req)).holderId);
    if (!(await holderAllowed(at.clientId, holder))) {
      return NextResponse.json({ error: "A team's holder is someone with a role at the team's client, or at a product of that client." }, { status: 400 });
    }
    const team = await setTeamHolder(id, holder);
    return team ? NextResponse.json({ team: await writtenRecord(team, sightFrom(req)) }) : NOT_FOUND();
  } catch (e) {
    return refusedAnswer(e);
  }
}
