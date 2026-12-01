import { NextResponse } from "next/server";
import { hello } from "@/lib/cells/coordinator";
import { agentCell, body, refused } from "@/lib/cells/http";
import { HELLO } from "@/lib/cells/hello-fields";
import { readFields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

/** A cell's agent says what the cell is (AFK-811), and is told what it serves and which chart to run. */
export async function POST(req: Request) {
  // Its answer's deadline counts from here (AFK-5322).
  const began = Date.now();
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const { tasks, ...report } = readFields(HELLO, read);
  try {
    return NextResponse.json(await hello(who.cellId, report, tasks, began));
  } catch (e) {
    return refused(403, (e as Error).message);
  }
}
