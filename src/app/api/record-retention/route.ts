import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld } from "@/lib/roles";
import { setRecordRetention } from "@/lib/held-settings";
import { RETENTION_MAX_MONTHS, RETENTION_MIN_MONTHS, retentionMonths, retentionMonthsOf } from "@/lib/retention";

export const dynamic = "force-dynamic";

/**
 * *Record retention* in Settings at All clients (AFK-1063): how many months
 * of the record this installation keeps, null for everything, and a
 * shortening that waits for a Guardrail approver on a hub.
 */
export async function GET(req: Request) {
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  const db = { ...(await import("@/lib/store/bound/audit")) };
  const open = (await db.openHeldSettings()).find((h) => h.what === "record_retention") ?? null;
  return NextResponse.json({
    hub: world.hub,
    months: await retentionMonths(),
    min: RETENTION_MIN_MONTHS,
    max: RETENTION_MAX_MONTHS,
    canEdit: !world.hub || (!!reader && isAdminAt(world, reader.id, { kind: "all" })),
    held: open ? { id: open.id, months: retentionMonthsOf(open.value), askedByName: open.askedByName, mine: !!reader && open.askedBy?.id === reader.id } : null,
  });
}

/** `{ months }`, a number or null for keep everything. Only an Admin at All clients. */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { months?: unknown };
  if (body.months !== null && typeof body.months !== "number") return NextResponse.json({ error: "say months: a number, or null to keep everything" }, { status: 400 });
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, { kind: "all" }))) {
    return NextResponse.json({ error: "only an Admin at All clients changes how long the record is kept" }, { status: 403 });
  }
  const outcome = await setRecordRetention(body.months, actor);
  if (outcome.kind === "error") return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  if (outcome.kind === "held") return NextResponse.json({ ok: true, held: outcome.held }, { status: 202 });
  return NextResponse.json({ ok: true, months: outcome.kind === "retained" ? outcome.months : null });
}
