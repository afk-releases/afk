import { NextResponse } from "next/server";
import { addGroupMapping } from "@/lib/store/bound/roles";
import { noteSettingWrite } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { adminOf, providerGroups } from "@/lib/people-view";
import { isRoleOrGroup, parseScopeKey, roleScopeRefusal, providerName, roleLabel } from "@/lib/roles";
import { recordDecision, scopeLabel } from "@/lib/approvals";

export const dynamic = "force-dynamic";

const ALL = { kind: "all" } as const;

/** The *⟨Provider⟩ groups* card (AFK-1037): each group value and the role it gives at a scope. */
export async function GET(req: Request) {
  const reader = await actorFrom(req);
  return NextResponse.json(await providerGroups(reader?.id ?? null));
}

/**
 * Map a group or app-role value to a role or approver group at a scope.
 * Whoever is in it holds that role from now on, as their last sign-in read
 * their groups. Only an Admin at All clients, on a hub.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const scope = parseScopeKey(body.scope);
  const value = typeof body.value === "string" ? body.value.trim() : "";
  if (!scope || !value || !isRoleOrGroup(body.role)) {
    return NextResponse.json({ error: "name a group value, a role or approver group, and a scope" }, { status: 400 });
  }
  const misplaced = roleScopeRefusal(body.role, scope);
  if (misplaced) return NextResponse.json({ error: misplaced }, { status: 400 });
  const admin = await adminOf(req, ALL);
  if (!admin.ok) return NextResponse.json({ error: admin.error }, { status: admin.status });
  const mapping = await addGroupMapping({ value, scope, role: body.role, by: admin.actor });
  await noteSettingWrite(req, "all", "provider group mapping", { value, scope: body.scope, role: body.role });
  await recordDecision({
    person: admin.actor,
    kind: "role",
    what: `Mapped ${providerName()} group ${value} to ${roleLabel(body.role)} at ${await scopeLabel(scope)}`,
    scope: ALL,
    world: admin.world,
  });
  return NextResponse.json(mapping);
}
