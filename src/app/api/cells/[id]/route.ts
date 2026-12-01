import { NextResponse } from "next/server";
import { forget } from "@/lib/cells/coordinator";
import { personOnly, refused } from "@/lib/cells/http";
import { PAUSE_STRENGTHS, type PauseStrength } from "@/lib/cells/types";
import { pauseCell, resumeCell, setCellCeiling } from "@/lib/capacity";
import { noteSettingWrite } from "@/lib/people";
import { actorFrom } from "@/lib/actor";
import { nudgeTick } from "@/lib/ready-sweep";

export const dynamic = "force-dynamic";

/**
 * A cell's room (AFK-1188): `ceiling`, the local cell's count of Do sessions
 * at once, and `pause`, a strength to pause at or raise to, or null to
 * resume. Each is checked before either is written. Raising the ceiling or
 * resuming nudges a tick, so the room it opened fills straight after the
 * press, which answers without waiting on it (AFK-3727).
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const no = personOnly(req);
  if (no) return no;
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as { ceiling?: unknown; pause?: unknown };
  const { ceiling, pause } = body;
  if (ceiling === undefined && pause === undefined) return refused(400, "send ceiling or pause");
  if (ceiling !== undefined && (typeof ceiling !== "number" || !Number.isInteger(ceiling) || ceiling < 0)) {
    return refused(400, "ceiling must be a whole number of at least 0");
  }
  if (pause !== undefined && pause !== null && !PAUSE_STRENGTHS.includes(pause as PauseStrength)) {
    return refused(400, `pause must be one of ${PAUSE_STRENGTHS.join(", ")}, or null to resume`);
  }
  try {
    if (ceiling !== undefined) await setCellCeiling(id, ceiling as number);
    if (pause === null) await resumeCell(id);
    else if (pause !== undefined) await pauseCell(id, pause as PauseStrength, (await actorFrom(req))?.name ?? null);
  } catch (e) {
    return refused(409, e instanceof Error ? e.message : String(e));
  }
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, "all", "cell.update", { id, ceiling, pause });
  nudgeTick();
  return NextResponse.json({ ok: true });
}

/** Forget a cell (AFK-811): its token is refused from now on, and its clients are left in no cell. */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const no = personOnly(req);
  if (no) return no;
  const { id } = await params;
  if (!(await forget(id))) return refused(404, "no such cell");
  // Who changed it (AFK-1036).
  await noteSettingWrite(req, "all", "cell.update", { id, forgotten: true });
  return NextResponse.json({ ok: true });
}
