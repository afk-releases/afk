import { NextResponse } from "next/server";
import { progressTask } from "@/lib/cells/coordinator";
import type { CellTaskProgress, CheckPodRoom, CheckPodStep } from "@/lib/cells/types";
import { OUTPUT_TAIL } from "@/lib/check-place/shared";
import { agentCell, body, refused } from "@/lib/cells/http";
import { readFields, type Fields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

/** Where a check's pod may stand (AFK-4435). */
const POD_ROOMS = new Set<CheckPodRoom>(["placed", "node", "room", "cell"]);
/** What a placed check pod may prepare (AFK-5810). */
const POD_STEPS = new Set<CheckPodStep>(["tree", "keep", "setup", "check"]);

/** Its fields, each checked: a task's id, output no longer than twice the tail kept, where a check's pod stands and what it prepares. */
const PROGRESS = {
  taskId: (v) => (typeof v === "string" && v.length > 0 && v.length <= 300 ? v : undefined),
  output: (v) => (typeof v === "string" ? v.slice(-OUTPUT_TAIL * 2) : undefined),
  pod: (v) => (typeof v === "string" && POD_ROOMS.has(v as CheckPodRoom) ? (v as CheckPodRoom) : undefined),
  step: (v) => (typeof v === "string" && POD_STEPS.has(v as CheckPodStep) ? (v as CheckPodStep) : undefined),
  pulling: (v) => (typeof v === "boolean" ? v : undefined),
} satisfies Fields<CellTaskProgress>;

/** A cell agent's word on a task it still runs (AFK-2288): a check's output so far, or where its pod stands (AFK-4435). */
export async function POST(req: Request) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const said = readFields(PROGRESS, read);
  if (said.taskId === undefined) return refused(400, "a taskId is needed");
  if (said.output === undefined && said.pod === undefined) return refused(400, "an output or a pod's place is needed");
  const answered = progressTask(who.cellId, said.taskId, { ...(said.output !== undefined ? { output: said.output } : {}), ...(said.pod !== undefined ? { pod: said.pod, ...(said.step !== undefined ? { step: said.step, pulling: said.pulling === true } : {}) } : {}) });
  if (answered === "not-yours") return refused(403, "that task was not asked of this cell");
  return NextResponse.json({ ok: true });
}
