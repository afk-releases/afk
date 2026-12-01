import { NextResponse } from "next/server";
import { removeGroupMapping } from "@/lib/store/bound/roles";
import { noteSettingWrite } from "@/lib/people";
import { adminOf } from "@/lib/people-view";
import { providerName, roleLabel, scopeKey } from "@/lib/roles";
import { recordDecision, scopeLabel } from "@/lib/approvals";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** Remove a group's mapping (AFK-1037): whoever held a role by it loses it at once. Only an Admin at All clients. */
export async function DELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const admin = await adminOf(req, { kind: "all" });
  if (!admin.ok) return NextResponse.json({ error: admin.error }, { status: admin.status });
  const removed = await removeGroupMapping(id);
  if (!removed) return NextResponse.json({ error: "not found" }, { status: 404 });
  await noteSettingWrite(req, "all", "provider group mapping removed", {
    value: removed.value,
    scope: scopeKey(removed.scope),
    role: removed.role,
  });
  await recordDecision({
    person: admin.actor,
    kind: "role",
    what: `Removed ${providerName()} group ${removed.value}'s ${roleLabel(removed.role)} at ${await scopeLabel(removed.scope)}`,
    scope: { kind: "all" },
    world: admin.world,
  });
  return NextResponse.json(removed);
}
