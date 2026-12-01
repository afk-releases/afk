import { NextResponse } from "next/server";
import { actorFrom } from "./actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld } from "./roles";
import { setSiemSink, siemChangeOf } from "./held-settings";
import { sinkView, type SiemScope } from "./siem-export";

/**
 * *SIEM export* in Settings (AFK-1061): the sink at All clients
 * (`/api/siem-export`) or a client's (`/api/clients/<id>/siem-export`), one
 * handler for both. The credential is never sent back: only whether one is
 * held.
 */

function roleScope(scope: SiemScope) {
  return scope.kind === "all" ? ({ kind: "all" } as const) : ({ kind: "client", id: scope.id } as const);
}

export async function getSiem(req: Request, scope: SiemScope): Promise<Response> {
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  const db = { ...(await import("./store/bound/audit")) };
  const at = roleScope(scope);
  const open = (await db.openHeldSettings()).find((h) => h.what === "siem_export" && h.scope.kind === at.kind && (at.kind === "all" || (h.scope.kind === "client" && h.scope.id === at.id))) ?? null;
  return NextResponse.json({
    hub: world.hub,
    ...(await sinkView(scope)),
    canEdit: !world.hub || (!!reader && isAdminAt(world, reader.id, at)),
    held: open
      ? { id: open.id, to: siemChangeOf(open.value)?.sink?.endpoint ?? null, askedByName: open.askedByName, mine: !!reader && open.askedBy?.id === reader.id }
      : null,
  });
}

/**
 * `{ endpoint, installation, header, credential }` to turn it on or change
 * it, `{ endpoint: null }` to turn it off. `credential` left out keeps the
 * one held; null drops it. Only an Admin at the sink's scope.
 */
export async function postSiem(req: Request, scope: SiemScope): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { endpoint?: unknown; installation?: unknown; header?: unknown; credential?: unknown };
  if (body.endpoint !== null && typeof body.endpoint !== "string") return NextResponse.json({ error: "say endpoint: a URL, or null to turn it off" }, { status: 400 });
  if (body.credential !== undefined && body.credential !== null && typeof body.credential !== "string") return NextResponse.json({ error: "credential is a string" }, { status: 400 });
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, roleScope(scope)))) {
    return NextResponse.json({ error: "only an Admin here changes the SIEM export" }, { status: 403 });
  }
  const next =
    typeof body.endpoint === "string" && body.endpoint.trim()
      ? {
          endpoint: body.endpoint.trim(),
          installation: typeof body.installation === "string" ? body.installation.trim() : "",
          header: typeof body.header === "string" && body.header.trim() ? body.header.trim() : null,
        }
      : null;
  const credential = typeof body.credential === "string" ? (body.credential.trim() || null) : (body.credential as null | undefined);
  const outcome = await setSiemSink(scope, next, credential, actor);
  if (outcome.kind === "error") return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  if (outcome.kind === "held") return NextResponse.json({ ok: true, held: outcome.held }, { status: 202 });
  return NextResponse.json({ ok: true, on: outcome.kind === "written" ? outcome.on : false });
}
