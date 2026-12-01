import { NextResponse } from "next/server";
import { answerResearchRequest, isResearchPod, nextResearchRequest } from "../cells/research";
import { researchWithToken } from "./tokens";
import { hashToken } from "../sign-in";
import type { ResearchOutcome } from "./types";

/**
 * A research pod's two routes (AFK-1007), reached under its own id at the
 * runner's paths, since its cell's forwarder passes only those: its inbox,
 * for the next request, and its events, for an answer. Null where the id is
 * no research pod's this hub knows, so the runner's route decides (a 401,
 * which sends an old pod's runner away).
 */
export async function researchRoute(req: Request, id: string, kind: "inbox" | "events"): Promise<Response | null> {
  if (!isResearchPod(id)) return null;
  const bearer = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer || researchWithToken(hashToken(bearer)) !== id) return NextResponse.json({ error: "not this research pod's token" }, { status: 401 });
  if (kind === "inbox") {
    const next = await nextResearchRequest(id);
    if (next === "over") return NextResponse.json({ error: "this research pod is over" }, { status: 401 });
    return NextResponse.json({ request: next });
  }
  const body = (await req.json().catch(() => null)) as { requestId?: unknown; outcome?: unknown } | null;
  if (!body || typeof body.requestId !== "string" || !body.outcome || typeof body.outcome !== "object") {
    return NextResponse.json({ error: "expected a research answer" }, { status: 400 });
  }
  const done = answerResearchRequest(id, body.requestId, body.outcome as ResearchOutcome);
  if (done === "over") return NextResponse.json({ error: "this research pod is over" }, { status: 401 });
  return NextResponse.json({ taken: done });
}
