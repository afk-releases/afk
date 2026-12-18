import { NextResponse } from "next/server";
import { getPerson } from "@/lib/store/bound/people";
import { getRoleGrant, grantRole, removeRoleGrant } from "@/lib/store/bound/roles";
import { noteSettingWrite } from "@/lib/people";
import { adminOf } from "@/lib/people-view";
import { isRoleOrGroup, parseScopeKey, roleScopeRefusal, providerName, roleLabel, sameScope, scopeKey } from "@/lib/roles";
import { recordDecision, scopeLabel } from "@/lib/approvals";
import { isProofSessionPerson } from "@/lib/proof-session";

export const dynamic = "force-dynamic";

/**
 * Give a person a role or an approver group at a scope (AFK-1037): a role
 * grant, recorded with the Admin who gave it. `replaces` names a grant at
 * the same scope that this one takes the place of (Change role…), which is
 * removed in the same step. Only an Admin of the scope, on a hub, and
 * never while *Roles from ⟨provider⟩ only* is on (AFK-1041), which turns
 * afk's own grants off. Recorded in Audit as the Admin's decision.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const scope = parseScopeKey(body.scope);
  if (!scope || typeof body.personId !== "string" || !isRoleOrGroup(body.role)) {
    return NextResponse.json({ error: "name a person, a scope and a role or approver group" }, { status: 400 });
  }
  const misplaced = roleScopeRefusal(body.role, scope);
  if (misplaced) return NextResponse.json({ error: misplaced }, { status: 400 });
  const admin = await adminOf(req, scope);
  if (!admin.ok) return NextResponse.json({ error: admin.error }, { status: admin.status });
  if (admin.world.providerOnly) {
    return NextResponse.json({ error: `Roles from ${providerName()} only is on, so afk adds no roles of its own: add them in ${providerName()}` }, { status: 409 });
  }
  const person = await getPerson(body.personId);
  if (!person) return NextResponse.json({ error: "No person has that id: a person appears at their first sign-in" }, { status: 404 });
  // Proof session's reach is afk's to work out on a fixture board, never a grant (AFK-9601).
  if (await isProofSessionPerson(person.id)) return NextResponse.json({ error: `${person.name} is a fixture identity, whose reach afk sets: nobody grants it a role` }, { status: 409 });
  if (typeof body.replaces === "string") {
    const old = await getRoleGrant(body.replaces);
    if (!old || old.personId !== person.id || !sameScope(old.scope, scope)) {
      return NextResponse.json({ error: "the grant it replaces isn't this person's at this scope" }, { status: 400 });
    }
    if (old.role !== body.role) {
      await removeRoleGrant(old.id, admin.actor);
      await noteSettingWrite(req, scopeKey(scope), "role grant removed", { person: { id: person.id, name: person.name }, role: old.role });
    }
  }
  const grant = await grantRole({ personId: person.id, scope, role: body.role, by: admin.actor });
  await noteSettingWrite(req, scopeKey(scope), "role grant", { person: { id: person.id, name: person.name }, role: grant.role });
  await recordDecision({
    person: admin.actor,
    kind: "role",
    what: `Added ${person.name} as ${/^[AEIOU]/.test(roleLabel(grant.role)) ? "an" : "a"} ${roleLabel(grant.role)} on ${await scopeLabel(scope)}`,
    scope,
    world: admin.world,
  });
  return NextResponse.json(grant);
}
