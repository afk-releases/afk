import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import type { RunnerCall } from "@/lib/runner-protocol";
import { markSession } from "@/lib/request-note";
import { runnerRoute } from "@/lib/runner-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A hook or permission call from a session's runner (AFK-659): the checkout
 * guard, the screen and simulator holds, the parked-peer `SendMessage`, the
 * classifier relays and the permission card. Held as long as the answer
 * takes. A request cut on the way (a cell's door cuts at 60 s) leaves the
 * call running, and the runner's resend under the same id joins it
 * (AFK-1115); a call cut off by a restart is sent again and posed again.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  markSession(id);
  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const call = read.json as RunnerCall | null;
  if (!call || typeof call.id !== "string") return NextResponse.json({ error: "expected a call" }, { status: 400 });
  return await runnerRoute(req, id, async (link) => NextResponse.json({ result: await link.call(call) }));
}
