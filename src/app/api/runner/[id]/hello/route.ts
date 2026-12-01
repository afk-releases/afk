import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import type { HelloReply, RunnerHello } from "@/lib/runner-protocol";
import { runnerRoute } from "@/lib/runner-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A runner saying it is alive and where (AFK-659). At least every ten
 * seconds, and at its next two-second look once any route answers it 409
 * (AFK-11118), so a restarted server hears from each runner still running
 * within about two seconds of its first refusal, and adopts it. The answer names the version of each of the session's tool
 * lists (AFK-783), so a runner learns an install changed them.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const hello = read.json as RunnerHello | null;
  if (!hello || typeof hello.port !== "number" || typeof hello.pid !== "number") {
    return NextResponse.json({ error: "expected a hello" }, { status: 400 });
  }
  return await runnerRoute(
    req,
    id,
    async (link) => NextResponse.json({ ok: true, tools: link.toolVersions() } satisfies HelloReply),
    hello,
  );
}
