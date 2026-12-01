import { NextResponse } from "next/server";
import { actorFrom } from "./actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld } from "./roles";
import { metricsChangeOf, setMetricsSink } from "./held-settings";
import { metricsSinkView } from "./health-metrics";

/**
 * *Health metrics* in Settings at All clients (AFK-2223): where afk's own
 * figures go as OpenTelemetry metrics, and how that is going. The
 * credential is never sent back: only whether one is held.
 */

/**
 * A plain handler, not `readRoute` with `memo` (Verification standard 2.16):
 * most of what it answers is the sender's status, kept in this process's
 * memory (`health-metrics.ts`), which moves each minute with no table
 * written, so a memo keyed on the store would hold a stale last send or
 * failure. It is read only while Settings at All clients is open, and costs
 * the role world, the open held settings, one setting and the credential's
 * presence.
 */
export async function getMetricsExport(req: Request): Promise<Response> {
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  const db = { ...(await import("./store/bound/audit")) };
  const open = (await db.openHeldSettings()).find((h) => h.what === "metrics_export") ?? null;
  return NextResponse.json({
    hub: world.hub,
    ...(await metricsSinkView()),
    canEdit: !world.hub || (!!reader && isAdminAt(world, reader.id, { kind: "all" })),
    held: open ? { id: open.id, to: metricsChangeOf(open.value)?.sink?.endpoint ?? null, askedByName: open.askedByName, mine: !!reader && open.askedBy?.id === reader.id } : null,
  });
}

/**
 * `{ endpoint, installation, header, credential }` to turn it on or change
 * it, `{ endpoint: null }` to turn it off. `credential` left out keeps the
 * one held; null drops it. Only an Admin at All clients.
 */
export async function postMetricsExport(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { endpoint?: unknown; installation?: unknown; header?: unknown; credential?: unknown };
  if (body.endpoint !== null && typeof body.endpoint !== "string") return NextResponse.json({ error: "say endpoint: a URL, or null to turn it off" }, { status: 400 });
  if (body.credential !== undefined && body.credential !== null && typeof body.credential !== "string") return NextResponse.json({ error: "credential is a string" }, { status: 400 });
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, { kind: "all" }))) {
    return NextResponse.json({ error: "only an Admin at All clients changes the health metrics" }, { status: 403 });
  }
  const next =
    typeof body.endpoint === "string" && body.endpoint.trim()
      ? {
          endpoint: body.endpoint.trim(),
          installation: typeof body.installation === "string" ? body.installation.trim() : "",
          header: typeof body.header === "string" && body.header.trim() ? body.header.trim() : null,
        }
      : null;
  const credential = typeof body.credential === "string" ? body.credential.trim() || null : (body.credential as null | undefined);
  const outcome = await setMetricsSink(next, credential, actor);
  if (outcome.kind === "error") return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  if (outcome.kind === "held") return NextResponse.json({ ok: true, held: outcome.held }, { status: 202 });
  return NextResponse.json({ ok: true, on: outcome.kind === "written" ? outcome.on : false });
}
