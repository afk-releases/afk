import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import { isAdminAt, keptRoleWorld, loadRoleWorld } from "@/lib/roles";
import { personFrom } from "@/lib/sign-in";
import { macPerson } from "@/lib/people";
import { purgeDocument, purgeLookup, PurgeRefused } from "@/lib/doc-purge";

export const dynamic = "force-dynamic";

/**
 * *Purge a deleted document* in Settings at All clients (AFK-6802). GET
 * with `?id=` looks a document id up; POST `{ id }` purges it. Only an
 * Admin at All clients, and only a person: a session's runner, a driver, a
 * Mac's agent, a cell or any other machine is refused both, since the
 * lookup names a deleted document's title and last owner.
 */
/**
 * Whether the gate took the caller for anything but a person: only a
 * signed-in person, or loopback, the one person on a Mac, gets past.
 */
function notAPerson(req: Request): boolean {
  const who = personFrom(req);
  return !!who && !who.startsWith("person:") && who !== "loopback";
}

export async function GET(req: Request) {
  if (notAPerson(req)) return NextResponse.json({ error: "only a person looks up a document to purge, never a session" }, { status: 403 });
  const id = new URL(req.url).searchParams.get("id")?.trim();
  if (!id) return NextResponse.json({ error: "say id: the deleted document's id" }, { status: 400 });
  const world = await keptRoleWorld();
  const reader = await actorFrom(req);
  if (world.hub && (!reader || !isAdminAt(world, reader.id, { kind: "all" }))) {
    return NextResponse.json({ error: "only an Admin at All clients purges a document" }, { status: 403 });
  }
  return NextResponse.json({ found: await purgeLookup(id) });
}

/** `{ id }`, a deleted document's id. */
export async function POST(req: Request) {
  if (notAPerson(req)) return NextResponse.json({ error: "only a person purges a document, never a session" }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as { id?: unknown };
  if (typeof body.id !== "string" || !body.id.trim()) return NextResponse.json({ error: "say id: the deleted document's id" }, { status: 400 });
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (world.hub && (!actor || !isAdminAt(world, actor.id, { kind: "all" }))) {
    return NextResponse.json({ error: "only an Admin at All clients purges a document" }, { status: 403 });
  }
  const person = actor ?? (world.hub ? null : await macPerson());
  if (!person) return NextResponse.json({ error: "sign in to purge a document" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, ...(await purgeDocument(body.id.trim(), person)) });
  } catch (e) {
    if (e instanceof PurgeRefused) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
