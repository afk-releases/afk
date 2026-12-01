import { NextResponse } from "next/server";
import { jsonOrRefusal, MACHINE_BODY_MAX } from "@/lib/capped-body";
import { exchangeMemory } from "@/lib/memory";
import type { MemoryExchange } from "@/lib/runner-protocol";
import { runnerRoute } from "@/lib/runner-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/**
 * A session's memory folder, kept in step with the store (AFK-657): its
 * runner's changes applied, and what the folder should hold sent back: what
 * changed since the version it names (AFK-726), or for a runner from before
 * that names none, every file with `MEMORY.md` generated among them.
 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const read = await jsonOrRefusal(req, MACHINE_BODY_MAX);
  if (read instanceof NextResponse) return read;
  const body = read.json as MemoryExchange | null;
  const since = body?.since;
  if (!body || !Array.isArray(body.put) || !Array.isArray(body.delete) || (since != null && typeof since !== "string")) {
    return NextResponse.json({ error: "expected a memory exchange" }, { status: 400 });
  }
  return await runnerRoute(req, id, async () => NextResponse.json(await exchangeMemory(id, body)));
}
