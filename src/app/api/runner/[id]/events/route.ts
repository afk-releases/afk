import { NextResponse } from "next/server";
import { jsonOrRefusal, RUNNER_EVENTS_MAX } from "@/lib/capped-body";
import type { EventsBatch } from "@/lib/runner-protocol";
import { runnerRoute } from "@/lib/runner-routes";
import { researchRoute } from "@/lib/research/routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A batch of a runner's outbox (AFK-659). Answered once the session has taken
 * all of it, with the highest sequence number applied, so a batch sent again
 * after a gap is applied once.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  // A research pod's (AFK-1007), which speaks its own shape here.
  const research = await researchRoute(req, id, "events");
  if (research) return research;
  const read = await jsonOrRefusal(req, RUNNER_EVENTS_MAX);
  if (read instanceof NextResponse) return read;
  const batch = read.json as EventsBatch | null;
  if (!batch || !Array.isArray(batch.events)) return NextResponse.json({ error: "expected events" }, { status: 400 });
  return await runnerRoute(req, id, async (link) => NextResponse.json({ acked: await link.deliver(batch.events) }));
}
