import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { TEAM_REASON_MAX } from "@/lib/domain/teams";
import { notAPersonRefusal } from "@/lib/person-only";
import { outsideRequest } from "@/lib/request-note";
import { getClient } from "@/lib/store/bound/clients";
import { declineTeamProposal, tellAdded } from "@/lib/team-proposal-settle";
import { bodyOf } from "@/lib/team-input";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; proposal: string }> };

/**
 * Don't add it… on a team a session proposed (AFK-14771): whoever steers
 * at the client, as the gate holds it, and a person's press alone. The
 * reason is optional; the proposal settles as not added, and its asker is
 * told outside the request. A proposal settled since it opened is refused,
 * and nothing is written.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Not adding a proposed team");
  if (refused) return refused;
  const { id, proposal } = await params;
  const client = await getClient(id);
  if (!client) return NextResponse.json({ error: "not found" }, { status: 404 });
  const reason = reasonOf(await bodyOf(req));
  if (typeof reason === "object" && reason !== null) return NextResponse.json(reason, { status: 400 });
  const settled = await declineTeamProposal(client.id, proposal, reason, await actorFrom(req));
  if (!settled) return NextResponse.json({ error: "Someone settled this proposal since you opened it, or it isn't this client's, so nothing was written." }, { status: 409 });
  outsideRequest(() => void tellAdded(settled.id));
  return NextResponse.json({ proposal: settled });
}

/** The person's reason from a body, trimmed, or null where they gave none; the refusal where it isn't words or runs past its cap. */
function reasonOf(body: Record<string, unknown>): string | null | { error: string } {
  const v = body.reason ?? null;
  if (v !== null && typeof v !== "string") return { error: "A reason is words." };
  const reason = (v ?? "").trim();
  return reason.length > TEAM_REASON_MAX ? { error: `A reason is at most ${TEAM_REASON_MAX} characters.` } : reason || null;
}
