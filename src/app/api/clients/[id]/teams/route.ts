import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import type { TeamsPayload } from "@/lib/domain/teams";
import { notAPersonRefusal } from "@/lib/person-only";
import { readRoute } from "@/lib/read-memo";
import { may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { getClient } from "@/lib/store/bound/clients";
import { createTeam, getTeamProposal } from "@/lib/store/bound/teams";
import { bodyOf, readHolder, readIds, readTeamName, readTeamPeople, refusedAnswer } from "@/lib/team-input";
import { mayHold, teamsCut, teamsPayload, writtenRecord } from "@/lib/teams";
import { proposalToAdd, tellAdded, type TeamToAdd } from "@/lib/team-proposal-settle";
import { outsideRequest } from "@/lib/request-note";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A client's teams (AFK-14294): the Teams page's read, on every nudge, for
 * anyone with a role at the client or at any of its products (the gate's
 * `under`). Remembered once for every reader and cut for each: a product a
 * reader can't open is its name alone, and what they may do at the client
 * is theirs. Who may hold a team and the client's unmanaged products are
 * `choices`, read as a dialog opens.
 */
export const GET = readRoute(
  async (_req: Request, { params }: Params) => {
    const client = await getClient((await params).id);
    if (!client) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json(await teamsPayload(client));
  },
  { memo: true, sight: (body: TeamsPayload, sight) => teamsCut(body, sight) },
);

/**
 * Add a team (AFK-14294, Laurence's answer 2): its name, its people by name
 * and role, its holder from those who hold a role at the client or any of
 * its products, and, from an Admin alone, the unmanaged products it runs.
 * Whoever steers at the client, as the gate holds it; a person's press alone.
 * With `proposal`, it adds a team a session proposed (AFK-14771), as
 * proposed or as the person changed it, and settles the proposal with it.
 */
export async function POST(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Adding a team");
  if (refused) return refused;
  const { id } = await params;
  const client = await getClient(id);
  if (!client) return NextResponse.json({ error: "not found" }, { status: 404 });
  try {
    const body = await bodyOf(req);
    const team = { clientId: client.id, name: readTeamName(body.name), people: readTeamPeople(body.people), holderPersonId: readHolder(body.holderId), productIds: readIds(body.productIds, "The products a team runs") };
    const wrong = await addRefusal(req, client, team);
    if (wrong) return wrong;
    return await added(req, client.id, typeof body.proposal === "string" && body.proposal ? body.proposal : null, team);
  } catch (e) {
    return refusedAnswer(e);
  }
}

/** The team added, and the record afk answers with; a proposed one by `addProposed`. */
async function added(req: Request, clientId: string, proposalId: string | null, team: TeamToAdd & { clientId: string }): Promise<Response> {
  if (proposalId) return await addProposed(req, clientId, proposalId, team);
  const made = await createTeam({ ...team, by: await actorFrom(req) });
  return NextResponse.json({ team: await writtenRecord(made, sightFrom(req)) }, { status: 201 });
}

/**
 * A proposed team added, as proposed or changed (AFK-14771): settled in the
 * team's own transaction, its asker told once it is made, outside the
 * request, and the proposal as settled handed back for the pane to draw.
 */
async function addProposed(req: Request, clientId: string, proposalId: string, team: TeamToAdd & { clientId: string }): Promise<Response> {
  const proposal = await proposalToAdd(clientId, proposalId, team);
  if ("refused" in proposal) return NextResponse.json({ error: proposal.refused }, { status: proposal.status });
  const made = await createTeam({ ...team, by: await actorFrom(req), proposal });
  outsideRequest(() => void tellAdded(proposal.id));
  return NextResponse.json({ team: await writtenRecord(made, sightFrom(req)), proposal: await getTeamProposal(proposal.id) }, { status: 201 });
}

/** Why a new team can't be added as its body says: a holder with no role under the client, or products named by someone not its Admin. */
async function addRefusal(req: Request, client: { id: string; name: string }, team: { holderPersonId: string | null; productIds: string[] }): Promise<Response | null> {
  if (team.holderPersonId && !(await mayHold(client.id, team.holderPersonId))) {
    return NextResponse.json({ error: `A team's holder is someone with a role at ${client.name}, or at a product of ${client.name}.` }, { status: 400 });
  }
  if (team.productIds.length === 0 || may(sightFrom(req), "admin", { kind: "client", id: client.id })) return null;
  return NextResponse.json({ error: `Only an Admin of ${client.name} names the products a team runs.` }, { status: 403 });
}
