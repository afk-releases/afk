import { NextResponse } from "next/server";
import { jsonOrRefusal, RUNNER_MCP_MAX } from "@/lib/capped-body";
import { CALL_ID_HEADER, TOOLS_HEADER, VIA_COMMAND, VIA_HEADER } from "@/lib/runner-protocol";
import { markSession, markTool } from "@/lib/request-note";
import { runnerRoute } from "@/lib/runner-routes";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; name: string }> };

/**
 * A session's own MCP server — `harness`, or `docs` on a client session's
 * runner from before AFK-8603 — over stateless HTTP
 * (AFK-659), proxied by its runner from the CLI. One JSON-RPC message per
 * POST, as `/api/mcp` serves the front door. Each answer names the version
 * of the tool list it comes from (AFK-783). A call through `afk-tool` is
 * marked as one (AFK-7504), so nothing it does waits past a shell call.
 * The request's signal says whether its runner still asks once the answer
 * comes (AFK-14080), so a call a lost pod never heard is told at its revive.
 */
export async function POST(req: Request, { params }: Params) {
  const { id, name } = await params;
  markSession(id);
  const read = await jsonOrRefusal(req, RUNNER_MCP_MAX);
  if (read instanceof NextResponse) return read;
  const message = read.json;
  markTool(message);
  return await runnerRoute(req, id, async (link) => {
    const answer = await link.mcp(name, message, req.headers.get(CALL_ID_HEADER), { command: req.headers.get(VIA_HEADER) === VIA_COMMAND, asking: req.signal });
    const version = link.toolVersions()?.[link.servedName(name)];
    const headers: Record<string, string> = version ? { [TOOLS_HEADER]: version } : {};
    return answer ? NextResponse.json(answer, { headers }) : new Response(null, { status: 202, headers });
  });
}
