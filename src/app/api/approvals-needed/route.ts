import { NextResponse } from "next/server";
import { refusal } from "@/lib/access";
import { APPROVER_GROUPS, type ApproverGroup } from "@/lib/domain/delivery-chains";
import { noteSettingWrite } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld, parseScopeKey, scopeKey } from "@/lib/roles";
import { neededCard, scopeLabel } from "@/lib/approvals";
import { addresseesOf } from "@/lib/owners";
import { setApprovalsNeeded } from "@/lib/held-settings";

export const dynamic = "force-dynamic";

/**
 * The *Approvals needed* card at a scope (AFK-1041, ADR 0079): how many
 * different people in each approver group must approve before a change goes
 * ahead, and where each number is set. `canEdit` for an Admin of the scope
 * on a hub; a Mac reads every number at 1, read-only.
 */
export async function GET(req: Request) {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope"));
  if (!scope) return NextResponse.json({ error: "name a scope: all, client:<id> or product:<id>" }, { status: 400 });
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  const here = await scopeLabel(scope);
  // Each level a number may come from, by name: this scope, its client, All clients.
  const names = new Map<string, string>([["all", "All clients"], [scopeKey(scope), here]]);
  if (scope.kind === "product") {
    const clientId = world.productClient.get(scope.id);
    if (clientId) names.set(`client:${clientId}`, await scopeLabel({ kind: "client", id: clientId }));
  }
  const rows = await neededCard(scope, (s) => names.get(scopeKey(s)) ?? "a level above", world);
  const open = (await (await import("@/lib/store/bound/audit")).openHeldSettings()).filter((h) => h.what === "approvals_needed" && scopeKey(h.scope) === scopeKey(scope));
  // Who a lowering would wait for: the Guardrail approvers here, but the reader.
  const db = { ...(await import("@/lib/store/bound/people")) };
  const people = new Map((await db.listPeople()).map((p) => [p.id, p.name]));
  const others = addresseesOf({ kind: "group", group: "guardrail", scope }, world)
    .filter((id) => id !== reader?.id)
    .map((id) => people.get(id) ?? "someone");
  return NextResponse.json({
    others,
    hub: world.hub,
    canEdit: world.hub && !!reader && isAdminAt(world, reader.id, scope),
    scope: here,
    rows,
    held: open.map((h) => ({ id: h.id, group: h.group, value: Number(h.value), askedBy: h.askedBy, askedByName: h.askedByName, mine: !!reader && h.askedBy?.id === reader.id })),
  });
}

/**
 * Set a group's number at a scope: `{ scope, group, value }`. A raise is
 * written at once; a lowering waits for a Guardrail approver other than the
 * asker, and answers 202 with the held setting. Only an Admin of the scope.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const scope = parseScopeKey(body.scope);
  const group = body.group as ApproverGroup;
  if (!scope || !APPROVER_GROUPS.includes(group) || typeof body.value !== "number") {
    return NextResponse.json({ error: "name a scope, an approver group and a number" }, { status: 400 });
  }
  const refused = refusal(req, "admin", scope, await scopeLabel(scope));
  if (refused) return refused;
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, scope))) {
    return NextResponse.json({ error: "only an Admin of this scope changes its settings" }, { status: 403 });
  }
  const outcome = await setApprovalsNeeded(scope, group, body.value, actor);
  if (outcome.kind === "error") return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  if (outcome.kind === "held") return NextResponse.json({ ok: true, held: outcome.held }, { status: 202 });
  await noteSettingWrite(req, scopeKey(scope), `approvals needed: ${group}`, outcome.needed);
  return NextResponse.json({ ok: true, needed: outcome.needed });
}
