import { NextResponse } from "next/server";
import { actReport, isActId, unknownAct } from "@/lib/mac-service/held-acts";
import { refused, sessionOfRequest } from "@/lib/mac-service/http";
import { HTTP_HOLD_MS, holdJob, jobReport, sessionJob, stopJob, waitAgainOverHttp } from "@/lib/mac-service/session-jobs";
import { closeSimulator } from "@/lib/simulators";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * One of the session's jobs; `?wait=1` holds until it ends, up to `HTTP_HOLD_MS` (AFK-646), short of
 * the machines door's 60 s cap on a request (AFK-5067). A job still queued or running then comes
 * back as it is, with a note saying to ask again. An act a route held past that (AFK-8135,
 * `held-acts.ts`) is read and waited on the same way, by its id.
 */
export async function GET(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  if (isActId(id)) {
    const act = await actReport(sessionId, id, new URL(req.url).searchParams.get("wait") === "1");
    return act ? NextResponse.json(act) : refused(404, unknownAct(id));
  }
  try {
    let job = await sessionJob(sessionId, id);
    if (new URL(req.url).searchParams.get("wait") === "1") job = (await holdJob(id, HTTP_HOLD_MS)) ?? job;
    return NextResponse.json(await jobReport(job, 400, waitAgainOverHttp(id)));
  } catch (e) {
    return refused(404, (e as Error).message);
  }
}

/**
 * Give a job up, or a lease back: its device shut down and kept, and gone from the session's screens.
 * `?discard=1` deletes a simulator lease's device instead (AFK-996), as close_simulator's `discard` does.
 */
export async function DELETE(req: Request, { params }: Params) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id } = await params;
  try {
    const found = await sessionJob(sessionId, id);
    if (found.kind === "simulator" && found.state === "leased") await closeSimulator(sessionId, id, { discard: new URL(req.url).searchParams.get("discard") === "1" });
    else await stopJob(id);
    const job = await sessionJob(sessionId, id);
    return NextResponse.json(await jobReport(job));
  } catch (e) {
    return refused(404, (e as Error).message);
  }
}
