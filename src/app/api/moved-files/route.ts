import { NextResponse } from "next/server";
import { actorFrom } from "@/lib/actor";
import type { Actor } from "@/lib/domain/jobs";
import { isAdminAt, keptRoleWorld, loadRoleWorld, type RoleWorld } from "@/lib/roles";
import { personFrom } from "@/lib/sign-in";
import { macPerson } from "@/lib/people";
import { deleteLeftFile, DeleteRefused, listLeftFiles } from "@/lib/moved-files";

export const dynamic = "force-dynamic";

/**
 * *Secret files left on afk-home* in Settings at All clients (AFK-10955).
 * GET lists each file the move into OpenBao left, with what it held, when
 * it moved and whether OpenBao holds the same value; POST `{ file }`
 * deletes one after reading it back. Only an Admin at All clients, and
 * only a person: a session's runner, a driver, a Mac's agent, a cell or any
 * other machine is refused both, since deleting production state is a
 * person's act under afk's Ops policy.
 */
function notAPerson(req: Request): boolean {
  const who = personFrom(req);
  if (!who) return false;
  return !who.startsWith("person:") && who !== "loopback";
}

/** On a hub, whether the caller is anyone but an Admin at All clients. */
function notAdmin(world: RoleWorld, actor: Actor | null): boolean {
  if (!world.hub) return false;
  return !actor || !isAdminAt(world, actor.id, { kind: "all" });
}

const refuse = (error: string) => NextResponse.json({ error }, { status: 403 });

export async function GET(req: Request) {
  if (notAPerson(req)) return refuse("only a person lists the secret files the move left, never a session");
  if (notAdmin(await keptRoleWorld(), await actorFrom(req))) return refuse("only an Admin at All clients sees the secret files the move left");
  return NextResponse.json({ files: await listLeftFiles() });
}

/** The person a delete is recorded as: the signed-in Admin, or off a hub the Mac's one person. */
async function deleter(req: Request): Promise<{ person: Actor } | { refused: NextResponse }> {
  if (notAPerson(req)) return { refused: refuse("only a person deletes a secret file, never a session") };
  const world = await loadRoleWorld();
  const actor = await actorFrom(req);
  if (notAdmin(world, actor)) return { refused: refuse("only an Admin at All clients deletes a secret file the move left") };
  const person = actor ?? (world.hub ? null : await macPerson());
  return person ? { person } : { refused: refuse("sign in to delete a secret file") };
}

/** `{ file }`, a path the record names. */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { file?: unknown };
  const who = await deleter(req);
  if ("refused" in who) return who.refused;
  if (typeof body.file !== "string" || !body.file.trim()) return NextResponse.json({ error: "say file: the path the list names" }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, ...(await deleteLeftFile(body.file, who.person)) });
  } catch (e) {
    if (e instanceof DeleteRefused) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
}
