import { NextResponse } from "next/server";
import { getSession } from "@/lib/store/bound/sessions";
import { ownerOfSessionId, setOwnerOfSession } from "@/lib/owners";
import { scopeOfSession } from "@/lib/scope-of";
import { assignMenu, ownerPatch, sessionHolds, sessionOwnerChangedBy } from "@/lib/assign";
import { notAPersonRefusal } from "@/lib/person-only";

type Params = { params: Promise<{ id: string }> };

/**
 * Assign… on a session's work (AFK-13841): the people who can answer its
 * questions, those who steer at its scope, each with what assigning them
 * would hold the session for (AFK-1053), and who owns it now.
 */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const session = await getSession(id);
  if (!session) return NextResponse.json({ error: "not found" }, { status: 404 });
  const scope = (await scopeOfSession(id)) ?? { kind: "all" as const };
  return NextResponse.json(await assignMenu({ kind: "steer", scope }, await ownerOfSessionId(id), await sessionHolds(id)));
}

/**
 * Assign a session's work from its Details or a question's footer
 * (AFK-1040, AFK-13841): a Do's is its todo's, so this moves the todo's
 * owner; anyone else's is the session's own. `{ personId }` or
 * `{ personId: null }`, as on the todo's route, by anyone who steers at its
 * scope and never a machine, with `from` where the press saw an owner. The
 * session is told on its next turn.
 */
export async function PATCH(req: Request, { params }: Params) {
  const refused = notAPersonRefusal(req, "Assigning work");
  if (refused) return refused;
  const { id } = await params;
  const session = await getSession(id);
  if (!session) return NextResponse.json({ error: "not found" }, { status: 404 });
  return await ownerPatch(
    req,
    (await scopeOfSession(id)) ?? { kind: "all" },
    (owner, by, onlyIf) => setOwnerOfSession(id, owner, { how: "reassigned", by }, onlyIf),
    () => sessionOwnerChangedBy(id),
  );
}
