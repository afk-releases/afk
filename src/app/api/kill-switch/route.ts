import { NextResponse } from "next/server";
import { macPerson } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld } from "@/lib/roles";
import { personOnly } from "@/lib/cells/http";
import { drillKillSwitch, engageKillSwitch, KillSwitchConflict, killSwitchView, releaseKillSwitch } from "@/lib/kill-switch";

export const dynamic = "force-dynamic";

/**
 * *Kill switch* in Settings at All clients (AFK-1062): whether it's
 * engaged, by whom and why, the Dos it rested, and its record with each
 * engagement's timings. Only an Admin at All clients throws, releases or
 * drills it, and never a session.
 */
export async function GET(req: Request) {
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  return NextResponse.json({
    ...(await killSwitchView()),
    canEdit: !world.hub || (!!reader && isAdminAt(world, reader.id, { kind: "all" })),
  });
}

/** `{ act: "engage" | "release", why }`, or `{ act: "drill" }`. */
export async function POST(req: Request) {
  const machine = personOnly(req);
  if (machine) return NextResponse.json({ error: "only a person throws or releases the kill switch, never a session" }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as { act?: unknown; why?: unknown };
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, { kind: "all" }))) {
    return NextResponse.json({ error: "only an Admin at All clients throws, releases or drills the kill switch" }, { status: 403 });
  }
  const person = actor ?? (world.hub ? null : await macPerson());
  const why = typeof body.why === "string" ? body.why : "";
  try {
    if (body.act === "engage") return NextResponse.json({ ok: true, act: await engageKillSwitch({ person, why }) });
    if (body.act === "release") return NextResponse.json({ ok: true, act: await releaseKillSwitch({ person, why }) });
    if (body.act === "drill") return NextResponse.json({ ok: true, act: await drillKillSwitch({ person }) });
  } catch (e) {
    if (e instanceof KillSwitchConflict) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
  return NextResponse.json({ error: "say act: engage, release or drill" }, { status: 400 });
}
