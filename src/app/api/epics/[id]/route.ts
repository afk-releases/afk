import { NextResponse } from "next/server";
import { getEpicWithMembers, updateEpic } from "@/lib/store/bound/epics";
import { productEpicsFor } from "@/lib/todo-maps";
import { EPIC_COLOURS, isEpicColour } from "@/lib/epic-colour";
import { readRoute } from "@/lib/read-memo";
import { epicFor } from "@/lib/ref-sight";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One epic as its pane draws it (AFK-257), by id or ref: what the Backlog
 * fetches for the epic it shows, having no product payload to read it from.
 */
export const GET = readRoute(async (_req: Request, { params }: Params) => {
  const { id } = await params;
  const epic = await getEpicWithMembers(id);
  if (!epic) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json((await productEpicsFor([epic]))[0]);
}, { memo: true, sight: epicFor });

/**
 * Write an epic's pill by hand (AFK-207): its label, and its colour
 * (AFK-617), which only a person picks: one of the ring's twelve names, and
 * anything else is a 400. Its title and body are a session's, with
 * update_epic, and are ignored here (TODO-73). Membership is not written here
 * either — any session writes it, with `epic` on add_todo and update_todo
 * (ADR 0025, AFK-1317) — and there is no create or delete beside it, since
 * only an exploration makes an epic and nothing deletes one yet.
 *
 * An absent key leaves that field alone; an empty label clears it.
 */
export async function PATCH(req: Request, { params }: Params) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "send a JSON object" }, { status: 400 });
  }
  if ("label" in body && typeof body.label !== "string") {
    return NextResponse.json({ error: "label must be a string" }, { status: 400 });
  }
  if ("colour" in body && !isEpicColour(body.colour)) {
    return NextResponse.json(
      { error: `colour must be one of ${EPIC_COLOURS.join(", ")}` },
      { status: 400 },
    );
  }
  try {
    const epic = await updateEpic(id, { label: body.label, colour: body.colour });
    if (!epic) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json(epic);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
