import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld, providerName } from "@/lib/roles";
import { askProviderOnly } from "@/lib/held-settings";

export const dynamic = "force-dynamic";

/**
 * *Roles from ⟨provider⟩ only* on the Sign-in card (AFK-1041, ADR 0079):
 * whether it's on, and a change of it waiting for a Guardrail approver. On
 * a Mac there is no provider, and so no lock.
 */
export async function GET(req: Request) {
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  const db = { ...(await import("@/lib/store/bound/audit")) };
  const open = (await db.openHeldSettings()).find((h) => h.what === "provider_only") ?? null;
  return NextResponse.json({
    hub: world.hub,
    provider: world.hub ? providerName() : null,
    on: !!world.providerOnly,
    canEdit: world.hub && !!reader && isAdminAt(world, reader.id, { kind: "all" }),
    held: open ? { id: open.id, value: open.value, askedBy: open.askedBy, askedByName: open.askedByName, mine: !!reader && open.askedBy?.id === reader.id } : null,
  });
}

/** Ask to turn it on or off, `{ on }`: always held for a Guardrail approver other than the asker. Only an Admin at All clients. */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { on?: unknown };
  if (typeof body.on !== "boolean") return NextResponse.json({ error: "say on: true or false" }, { status: 400 });
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, { kind: "all" }))) {
    return NextResponse.json({ error: "only an Admin at All clients changes sign-in" }, { status: 403 });
  }
  const outcome = await askProviderOnly(body.on, actor);
  if (outcome.kind === "error") return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  return NextResponse.json({ ok: true, held: outcome.kind === "held" ? outcome.held : null }, { status: 202 });
}
