import { NextResponse } from "next/server";
import { epicsByRefs } from "@/lib/store/bound/epics";
import { journeysByRefs } from "@/lib/store/bound/journeys";
import { todosByRefs } from "@/lib/store/bound/products";
import { sessionsByRefs } from "@/lib/store/bound/sessions";
import { isPassJob } from "@/lib/job-profiles";
import { type RoleScope } from "@/lib/domain/jobs";
import { REF_KINDS_MAX, type RefKind } from "@/lib/domain/journeys";
import { isRoleJob, type HarnessSession } from "@/lib/domain/sessions";
import { isRef, normalizeRef } from "@/lib/refs";
import { readRoute } from "@/lib/read-memo";
import { refKindsFor } from "@/lib/ref-sight";
import { trustWordsFor } from "@/lib/todo-maps";

export const dynamic = "force-dynamic";

type RefKinds = { refs: Record<string, RefKind> };

/**
 * What each of a page's refs names, for the icon on it (AFK-1835):
 * `?refs=AFK-1,AFK-2`, at most `REF_KINDS_MAX` of them, answered from four
 * reads however many there are (AFK-719): the todos, the epics, the journeys
 * (AFK-1850) and the sessions carrying them, each asked only of the refs the
 * ones before didn't have, since the counter is shared; and, for the trust
 * todos among them, the document each amends (AFK-11181).
 *
 * A ref that names nothing is absent, and so is one the reader can't see:
 * the cut deletes it, so the two are byte for byte the same (AFK-1131).
 */
export const GET = readRoute(async (req: Request) => {
  const asked = new URL(req.url).searchParams.get("refs") ?? "";
  const refs = [...new Set(asked.split(",").map(normalizeRef).filter(isRef))];
  if (refs.length > REF_KINDS_MAX) {
    return NextResponse.json({ error: `at most ${REF_KINDS_MAX} refs a request` }, { status: 400 });
  }
  const todos = await todosByRefs(refs);
  // The document each trust todo amends, for its icon's word (AFK-11181).
  const trusts = await trustWordsFor([...todos.values()]);
  const rest = refs.filter((r) => !todos.has(r));
  const epics = await epicsByRefs(rest);
  const afterEpics = rest.filter((r) => !epics.has(r));
  const journeys = await journeysByRefs(afterEpics);
  const sessions = await sessionsByRefs(afterEpics.filter((r) => !journeys.has(r)));
  const out: Record<string, RefKind> = {};
  for (const ref of refs) {
    const todo = todos.get(ref);
    const epic = epics.get(ref);
    const journey = journeys.get(ref);
    const session = sessions.get(ref);
    if (todo) out[ref] = { names: "todo", kind: todo.kind, hold: todo.hold, productId: todo.productId, milestone: todo.milestoneAt !== null, ...(todo.issue?.restricted ? { restricted: true } : {}), ...(todo.hold === "ask" && todo.clickOp ? { clickOp: true } : {}), ...trusts[ref] };
    else if (epic) out[ref] = { names: "epic", colour: epic.colour, productId: epic.productId };
    else if (journey) out[ref] = { names: "journey", productId: journey.productId };
    else if (session) out[ref] = sessionKind(session);
  }
  return NextResponse.json({ refs: out } satisfies RefKinds);
}, { sight: (body: RefKinds, sight) => ({ refs: refKindsFor(body.refs, sight) }) });

/** A session's ref: a manager by its role, a pass by which, anything else an exploration. */
function sessionKind(session: HarnessSession): RefKind {
  const scope: RoleScope =
    session.altitude === "client" ? { kind: "client", id: session.attachId } : { kind: "product", id: session.attachId };
  if (isRoleJob(session.job)) return { names: "role", role: session.job, scope };
  if (isPassJob(session.job)) return { names: "pass", pass: session.job, scope };
  return { names: "exploration", scope };
}
