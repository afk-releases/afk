import { NextResponse } from "next/server";
import { may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { getClient } from "@/lib/store/bound/clients";
import { teamChoices } from "@/lib/teams";

export const dynamic = "force-dynamic";

/**
 * What a team's dialogs choose from (AFK-14294), read as Add a team, Who
 * holds it or Tie a product opens, never on a nudge: who may hold a team,
 * for whoever steers at the client as the gate holds it, and the client's
 * unmanaged products to an Admin of it alone.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const client = await getClient((await params).id);
  if (!client) return NextResponse.json({ error: "not found" }, { status: 404 });
  const admin = may(sightFrom(req), "admin", { kind: "client", id: client.id });
  return NextResponse.json(await teamChoices(client.id, client.name, admin));
}
