import { NextResponse } from "next/server";
import { reportTask } from "@/lib/cells/coordinator";
import { agentCell, body, refused } from "@/lib/cells/http";

export const dynamic = "force-dynamic";

/** A cell agent's answer to a task (AFK-811): how a delivery's copy went. */
export async function POST(req: Request) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  if (typeof b.taskId !== "string") return refused(400, "a taskId is needed");
  const answered = reportTask(who.cellId, b.taskId, {
    ok: b.ok === true,
    result: b.result && typeof b.result === "object" ? (b.result as Record<string, unknown>) : undefined,
    error: typeof b.error === "string" ? b.error.slice(0, 8_000) : undefined,
  });
  if (answered === "not-yours") return refused(403, "that task was not asked of this cell");
  return NextResponse.json({ ok: true });
}
