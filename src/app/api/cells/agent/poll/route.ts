import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import { poll } from "@/lib/cells/coordinator";
import { agentCell } from "@/lib/cells/http";
import { routeHeard } from "@/lib/adoption-grace";
import { sessionReport } from "@/lib/cells/session-report";
import { heldTasks } from "@/lib/dial-out/mailbox";
import type { CellPoll } from "@/lib/cells/types";
import { readFields, type Fields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

/** A poll, read through a table of every key it declares (AFK-2014). */
const POLL = { sessions: sessionReport, tasks: heldTasks } satisfies Fields<CellPoll>;

/**
 * A cell agent's long poll (AFK-811): the clients it serves, the chart to
 * run, and any task, held up to 25 s. An agent that runs sessions (AFK-639)
 * reports them in the body, and is told what becomes of each Sandbox. The
 * tasks it holds (AFK-1794) fail any it was handed and lost.
 */
export async function POST(req: Request) {
  // Its 35 s warning counts from here, so the time it reports before the hold includes the agent's auth and the body's parse (AFK-4589).
  const began = Date.now();
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  // It came through the door its cell's runners use, so a restart's spared runners aren't cut off (AFK-5764).
  routeHeard();
  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const b = readFields(POLL, read.json ?? {});
  return NextResponse.json(await poll(who.cellId, undefined, b.sessions, b.tasks, began));
}
