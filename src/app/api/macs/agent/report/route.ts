import { NextResponse } from "next/server";
import { reportJob, reportTask } from "@/lib/mac-service/coordinator";
import { agentMac, body, refused } from "@/lib/mac-service/http";
import type { MacJobState } from "@/lib/mac-service/types";

export const dynamic = "force-dynamic";

const STATES: MacJobState[] = ["running", "leased", "done", "failed", "released", "cancelled"];

/** An agent reports on a job (its state, log and result) or answers a command (AFK-646). */
export async function POST(req: Request) {
  const who = await agentMac(req);
  if (who instanceof NextResponse) return who;
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  if (typeof b.taskId === "string") {
    const answered = reportTask(who.macId, b.taskId, {
      ok: b.ok === true,
      result: b.result && typeof b.result === "object" ? (b.result as Record<string, unknown>) : undefined,
      error: typeof b.error === "string" ? b.error : undefined,
    });
    // Only the Mac a task was asked of answers it (AFK-1095); one that timed out is let be.
    if (answered === "not-yours") return refused(403, "that task was not asked of this Mac");
    return NextResponse.json({ ok: true });
  }
  if (typeof b.jobId !== "string") return refused(400, "a jobId or a taskId is needed");
  if (b.state !== undefined && !STATES.includes(b.state as MacJobState)) return refused(400, `no such state: ${String(b.state)}`);
  try {
    // The job's state as afk now holds it: an agent whose lease afk has
    // already ended gives the device back (AFK-681).
    const state = await reportJob(who.macId, {
      jobId: b.jobId,
      state: b.state as MacJobState | undefined,
      log: typeof b.log === "string" ? b.log : undefined,
      result: b.result && typeof b.result === "object" ? (b.result as Record<string, unknown>) : undefined,
      error: typeof b.error === "string" ? b.error : undefined,
    });
    return NextResponse.json({ ok: true, state });
  } catch (e) {
    return refused(409, (e as Error).message);
  }
}
