import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { sightFrom } from "@/lib/sight-header";
import { getTeam } from "@/lib/store/bound/teams";
import { getPendingGuest, linkGuest, namePendingGuest, removePendingGuest, unlinkGuest } from "@/lib/store/bound/roles";
import { bodyOf, readPending, refusedAnswer } from "@/lib/team-input";
import { guestCandidates, writtenRecord } from "@/lib/teams";
import { pendingExpiry, pendingRefusal, recordEntry } from "@/lib/guests";
import { loadRoleWorld } from "@/lib/roles";
import { TEAM_PERSON_MAX } from "@/lib/domain/teams";

export const dynamic = "force-dynamic";

const NOT_FOUND = () => NextResponse.json({ error: "not found" }, { status: 404 });

/** The person row a seat stands for, as the body names it: one of the team's own rows, by its name. */
function rowOf(v: unknown, people: { name: string }[]): string {
  const name = typeof v === "string" ? v.trim() : "";
  const row = people.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
  if (!name || name.length > TEAM_PERSON_MAX || !row) throw new RowRefused();
  return row.name;
}

class RowRefused extends Error {}

/**
 * Give a Guest seat on a team's person row (AFK-14304), as only an Admin of
 * the team's client may, since it reaches the team's item: `personId`, a
 * person who holds Guest at the client; or `pending`, someone not in afk
 * yet by name and email address, who becomes that Guest at their first
 * sign-in. The gate holds the Admin (`route-manifest.ts`); this checks the
 * row and the Guest.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Giving a Guest seat");
  if (refused) return refused;
  const team = await getTeam((await params).id);
  if (!team) return NOT_FOUND();
  const actor = await actorFrom(req);
  try {
    const body = await bodyOf(req);
    const seat = { team, rowName: rowOf(body.rowName, team.people), actor };
    const unseated = body.pending !== undefined ? await seatPending(seat, body.pending) : await seatGuest(seat, body.personId);
    return unseated ?? NextResponse.json({ team: await writtenRecord(team, sightFrom(req)) });
  } catch (e) {
    if (e instanceof RowRefused) return NextResponse.json({ error: "Name one of the team's people, as their row reads." }, { status: 400 });
    return refusedAnswer(e);
  }
}

type Seat = { team: { id: string; clientId: string }; rowName: string; actor: Awaited<ReturnType<typeof actorFrom>> };

/** Name someone not in afk yet for the row; the refusal, or null once named. */
async function seatPending({ team, rowName, actor }: Seat, pending: unknown): Promise<Response | null> {
  const refusal = pendingRefusal(await loadRoleWorld(), actor, team.clientId);
  if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });
  const who = readPending(pending);
  const entry = await namePendingGuest({ clientId: team.clientId, teamId: team.id, asHolder: false, rowName, name: who.name, email: who.email, by: actor, expiresAt: pendingExpiry() });
  // Null where the team was removed since it was read (AFK-14467): nothing named, so nothing for Audit.
  if (!entry) return NOT_FOUND();
  await recordEntry(actor, entry, "named");
  return null;
}

/** Link a Guest at the team's client to the row; the refusal, or null once linked. */
async function seatGuest({ team, rowName, actor }: Seat, v: unknown): Promise<Response | null> {
  const personId = typeof v === "string" ? v : "";
  if (!(await guestCandidates(team.clientId, "")).some((g) => g.id === personId)) {
    return NextResponse.json({ error: "Pick someone who holds Guest at the team's client: give them Guest on People first." }, { status: 400 });
  }
  // False where the team was removed since it was read (AFK-14467).
  return (await linkGuest({ teamId: team.id, personId, rowName, by: actor })) ? null : NOT_FOUND();
}

/**
 * Take a Guest seat off a team (AFK-14304): `personId`, a Guest who belongs
 * to it, who keeps Guest at the client but no longer reaches its item; or
 * `pendingId`, an entry for it not yet used, which goes. An Admin's, as
 * giving one is.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Taking a Guest seat off a team");
  if (refused) return refused;
  const team = await getTeam((await params).id);
  if (!team) return NOT_FOUND();
  const body = await bodyOf(req);
  if (typeof body.pendingId === "string") {
    const entry = await getPendingGuest(body.pendingId);
    if (!entry || entry.teamId !== team.id) return NOT_FOUND();
    const gone = await removePendingGuest(entry.id);
    if (gone) await recordEntry(await actorFrom(req), gone, "removed");
  } else if (typeof body.personId !== "string" || !(await unlinkGuest(team.id, body.personId))) {
    return NOT_FOUND();
  }
  return NextResponse.json({ team: await writtenRecord(team, sightFrom(req)) });
}
