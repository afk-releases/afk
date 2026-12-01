import { NextResponse } from "next/server";
import { getPerson } from "@/lib/store/bound/people";
import { getRoleGrant, removeRoleGrant } from "@/lib/store/bound/roles";
import { noteSettingWrite } from "@/lib/people";
import { adminOf } from "@/lib/people-view";
import { roleLabel, scopeKey } from "@/lib/roles";
import { recordDecision, scopeLabel } from "@/lib/approvals";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * Remove a role grant (AFK-1037): the row stays, stamped with the Admin who
 * removed it and when. A role from the hub's chart or a provider group is
 * no grant, so nothing here takes it away.
 */
export async function DELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const grant = await getRoleGrant(id);
  if (!grant || grant.removedAt) return NextResponse.json({ error: "not found" }, { status: 404 });
  const admin = await adminOf(req, grant.scope);
  if (!admin.ok) return NextResponse.json({ error: admin.error }, { status: admin.status });
  const removed = await removeRoleGrant(id, admin.actor);
  if (!removed) return NextResponse.json({ error: "not found" }, { status: 404 });
  const person = await getPerson(grant.personId);
  await noteSettingWrite(req, scopeKey(grant.scope), "role grant removed", {
    person: { id: grant.personId, name: person?.name ?? "" },
    role: grant.role,
  });
  await recordDecision({
    person: admin.actor,
    kind: "role",
    what: `Removed ${person?.name ?? "someone"} as ${roleLabel(grant.role)} on ${await scopeLabel(grant.scope)}`,
    scope: grant.scope,
    world: admin.world,
  });
  return NextResponse.json(removed);
}
