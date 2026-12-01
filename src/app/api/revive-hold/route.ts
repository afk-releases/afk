import { NextResponse } from "next/server";
import { macPerson } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { isAdminAt, loadRoleWorld } from "@/lib/roles";
import { personOnly } from "@/lib/cells/http";
import { releaseReviveHold, ReviveHoldConflict, reviveHoldView } from "@/lib/revive-hold";

export const dynamic = "force-dynamic";

/**
 * A restored board's hold on revives (AFK-3342), on Settings at All
 * clients: why it stands and the sessions a carry couldn't keep. Only an
 * Admin at All clients releases it early, with why, and never a session.
 */
export async function GET() {
  return NextResponse.json(await reviveHoldView());
}

/** `{ act: "release", why }`. */
export async function POST(req: Request) {
  const machine = personOnly(req);
  if (machine) return NextResponse.json({ error: "only a person releases the hold on revives, never a session" }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as { act?: unknown; why?: unknown };
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, { kind: "all" }))) {
    return NextResponse.json({ error: "only an Admin at All clients releases the hold on revives" }, { status: 403 });
  }
  if (body.act !== "release") return NextResponse.json({ error: "say act: release" }, { status: 400 });
  const person = actor ?? (world.hub ? null : await macPerson());
  try {
    await releaseReviveHold({ person, why: typeof body.why === "string" ? body.why : "" });
  } catch (e) {
    if (e instanceof ReviveHoldConflict) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return NextResponse.json({ ok: true });
}
