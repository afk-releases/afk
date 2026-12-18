import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { setTeamHolder, teamAt, getTeam } from "@/lib/store/bound/teams";
import { namePendingGuest, removePendingHolder } from "@/lib/store/bound/roles";
import { bodyOf, readHolder, readPending, refusedAnswer } from "@/lib/team-input";
import { mayHold, writtenRecord } from "@/lib/teams";
import { pendingExpiry, pendingRefusal, recordEntry } from "@/lib/guests";
import { loadRoleWorld } from "@/lib/roles";

export const dynamic = "force-dynamic";

/** Whether a holder may hold a team of this client: nobody, someone with a role there or at one of its products, or, named by an Admin, someone who holds Guest there (AFK-14304). */
async function holderAllowed(clientId: string, holder: string | null, admin: boolean): Promise<boolean> {
  return holder === null || (await mayHold(clientId, holder, admin));
}

const NOT_FOUND = () => NextResponse.json({ error: "not found" }, { status: 404 });

/**
 * Name a team's holder, or nobody (AFK-14294): whoever steers at its
 * client, never under `addressed` (the Security standard's *Routes*), and
 * only someone who holds a role at the client or at one of its products.
 * An Admin of the client may also name someone who holds Guest there, or,
 * with `pending`, someone not in afk yet by name and email address, who
 * becomes the holder with Guest at their first sign-in (AFK-14304). Naming
 * anyone takes back a holder named before.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Naming a team's holder");
  if (refused) return refused;
  const { id } = await params;
  const at = await teamAt(id);
  if (!at) return NOT_FOUND();
  const admin = may(sightFrom(req), "admin", { kind: "client", id: at.clientId });
  try {
    const body = await bodyOf(req);
    if (body.pending !== undefined) return await namePending(req, id, at.clientId, readPending(body.pending));
    const holder = readHolder(body.holderId);
    if (!(await holderAllowed(at.clientId, holder, admin))) {
      return NextResponse.json({ error: "A team's holder is someone with a role at the team's client, or at a product of that client. Only an Admin names a Guest." }, { status: 400 });
    }
    const team = await setTeamHolder(id, holder);
    if (!team) return NOT_FOUND();
    const gone = await removePendingHolder(id);
    if (gone) await recordEntry(await actorFrom(req), gone, "removed");
    return NextResponse.json({ team: await writtenRecord(team, sightFrom(req)) });
  } catch (e) {
    return refusedAnswer(e);
  }
}

/** Name someone not in afk yet as the holder (AFK-14304): an Admin's act, which takes the team's holder away until they sign in. */
async function namePending(req: Request, teamId: string, clientId: string, who: { name: string; email: string }): Promise<Response> {
  const actor = await actorFrom(req);
  const refusal = pendingRefusal(await loadRoleWorld(), actor, clientId);
  if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });
  const entry = await namePendingGuest({ clientId, teamId, asHolder: true, rowName: null, name: who.name, email: who.email, by: actor, expiresAt: pendingExpiry() });
  // Null where the team was removed since it was read (AFK-14467): nothing named, so nothing for Audit.
  if (!entry) return NOT_FOUND();
  await recordEntry(actor, entry, "named");
  const team = await getTeam(teamId);
  return team ? NextResponse.json({ team: await writtenRecord(team, sightFrom(req)) }) : NOT_FOUND();
}
