import { NextResponse } from "next/server";
import { readRoute } from "@/lib/read-memo";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { getClient } from "@/lib/store/bound/clients";
import { getTeam } from "@/lib/store/bound/teams";
import type { TeamBrief } from "@/lib/domain/teams";
import { briefCut, briefPayload, type WholeBrief } from "@/lib/team-brief";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A team's Inbox item's pane (AFK-14296): the brief, read as the pane opens
 * and on every nudge while it is open, remembered once for every reader and
 * cut for each (`briefCut`): read as its client's teams are (`under`).
 */
export const GET = readRoute(
  async (_req: Request, { params }: Params) => {
    const team = await getTeam((await params).id);
    const client = team ? await getClient(team.clientId) : null;
    if (!team || !client) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json(await briefPayload(team, client));
  },
  { memo: true, sight: (body: TeamBrief, sight, req) => briefCut(body as unknown as WholeBrief, sight, personIdOf(personFrom(req))) },
);
