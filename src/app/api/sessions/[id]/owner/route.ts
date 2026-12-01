import { NextResponse } from "next/server";
import { getSession } from "@/lib/store/bound/sessions";
import { actorFrom } from "@/lib/actor";
import { ownerFromBody, setOwnerOfSession } from "@/lib/owners";
import { scopeOfSession } from "@/lib/scope-of";

type Params = { params: Promise<{ id: string }> };

/**
 * Reassign a session's work from its Details (AFK-1040): a Do's is its
 * todo's, so this moves the todo's owner; anyone else's is the session's
 * own. `{ personId }` or `{ personId: null }`, as on the todo's route, by an
 * Admin of its scope. The session is told on its next turn.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  const session = await getSession(id);
  if (!session) return NextResponse.json({ error: "not found" }, { status: 404 });
  const scope = (await scopeOfSession(id)) ?? { kind: "all" as const };
  const owner = await ownerFromBody(await req.json().catch(() => null), scope);
  if ("error" in owner) return NextResponse.json({ error: owner.error }, { status: 400 });
  const { owner: now } = await setOwnerOfSession(id, owner.owner, { how: "reassigned", by: await actorFrom(req) });
  return NextResponse.json({ owner: now });
}
