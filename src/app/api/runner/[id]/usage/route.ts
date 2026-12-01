import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import { recordRunnerUsage } from "@/lib/resource-sweep";
import type { UsageReport } from "@/lib/runner-protocol";
import { runnerRoute } from "@/lib/runner-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * What a session's runner and its CLI's tree used since its last report
 * (AFK-739): samples stored against the runner life, and the CLI's session
 * id remembered, so a Compose service started from its scratchpad is put
 * down to it.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const body = read.json as UsageReport | null;
  if (!body || typeof body.run !== "string" || !Array.isArray(body.samples)) {
    return NextResponse.json({ error: "expected a usage report" }, { status: 400 });
  }
  return await runnerRoute(req, id, async () => {
    await recordRunnerUsage(id, body);
    return NextResponse.json({});
  });
}
