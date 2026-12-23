import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { notAPersonRefusal } from "@/lib/person-only";
import { may } from "@/lib/sight";
import { sightFrom } from "@/lib/sight-header";
import { teamAt, getTeam } from "@/lib/store/bound/teams";
import { namePendingGuest, setHolderFrom } from "@/lib/store/bound/roles";
import { fromIn } from "@/lib/assign";
import { HolderMoved, holderKey, type HolderNow } from "@/lib/domain/team-holder";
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
 * anyone takes back a holder named before. With `from`, whom the press saw
 * the team with (a person's id, `pending:<id>` for one named before sign-in,
 * or null for nobody), it is written only while that still stands, and a
 * change made first answers 409 naming whom it is with now (AFK-14974);
 * without it, as a caller before AFK-14974 sends, it is written whatever
 * stands. afk's answer names the team and whom it is with (`holder`).
 */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = notAPersonRefusal(req, "Naming a team's holder");
  if (refused) return refused;
  const { id } = await params;
  const at = await teamAt(id);
  if (!at) return NOT_FOUND();
  try {
    const body = await bodyOf(req);
    const said = fromIn(body);
    if ("error" in said) return NextResponse.json({ error: said.error }, { status: 400 });
    const named = { req, teamId: id, clientId: at.clientId, from: said.from };
    return await (body.pending !== undefined ? namePending(named, readPending(body.pending)) : nameHolder(named, readHolder(body.holderId)));
  } catch (e) {
    if (e instanceof HolderMoved) return await moved(id, e.now);
    return refusedAnswer(e);
  }
}

/** What naming a holder is handed: the request, the team and its client, and whom the press saw it with (`from`), where it said. */
type Naming = { req: Request; teamId: string; clientId: string; from: string | null | undefined };

/** Name someone in afk as the holder, or nobody: one who may hold a team of the client, a Guest only by an Admin. */
async function nameHolder({ req, teamId, clientId, from }: Naming, holder: string | null): Promise<Response> {
  const admin = may(sightFrom(req), "admin", { kind: "client", id: clientId });
  if (!(await holderAllowed(clientId, holder, admin))) {
    return NextResponse.json({ error: "A team's holder is someone with a role at the team's client, or at a product of that client. Only an Admin names a Guest." }, { status: 400 });
  }
  const set = await setHolderFrom(teamId, holder, from);
  if (!set) return NOT_FOUND();
  if (set.removed) await recordEntry(await actorFrom(req), set.removed, "removed");
  return answer(req, teamId);
}

/** Name someone not in afk yet as the holder (AFK-14304): an Admin's act, which takes the team's holder away until they sign in. */
async function namePending({ req, teamId, clientId, from }: Naming, who: { name: string; email: string }): Promise<Response> {
  const actor = await actorFrom(req);
  const refusal = pendingRefusal(await loadRoleWorld(), actor, clientId);
  if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });
  const entry = await namePendingGuest({ clientId, teamId, asHolder: true, rowName: null, name: who.name, email: who.email, by: actor, expiresAt: pendingExpiry(), from });
  // Null where the team was removed since it was read (AFK-14467): nothing named, so nothing for Audit.
  if (!entry) return NOT_FOUND();
  await recordEntry(actor, entry, "named");
  return answer(req, teamId);
}

/** afk's answer to a holder named: the team as it now stands, and whom it is with. */
async function answer(req: Request, teamId: string): Promise<Response> {
  const team = await getTeam(teamId);
  if (!team) return NOT_FOUND();
  const written = await writtenRecord(team, sightFrom(req));
  return NextResponse.json({ team: written, holder: holderOf(written) });
}

/** Whom a team is with, as an assign's answer names it: its holder, or the one named before sign-in, by `holderKey`. */
function holderOf(team: { holder: HolderNow; seats?: { asHolder: boolean; pendingId: string | null; name: string }[] }): HolderNow {
  if (team.holder) return team.holder;
  const named = team.seats?.find((s) => s.asHolder);
  return named?.pendingId ? { id: holderKey({ pendingId: named.pendingId }), name: named.name } : null;
}

/** A press made on a read that no longer stands (AFK-14974): a 409 naming whom the team is with now, which the press draws. */
async function moved(teamId: string, now: HolderNow): Promise<Response> {
  const team = await getTeam(teamId);
  const name = team?.name ?? "the team";
  const error = now ? `${now.name} holds ${name} now.` : `Nobody holds ${name} now.`;
  return NextResponse.json({ error, holder: now }, { status: 409 });
}
