import { frontDoorTools } from "@/lib/tools/surfaces";
import { liveTodoIds } from "@/lib/todo-maps";
import { answerRpc, toolSet } from "@/lib/mcp-rpc";
import { FRONT_DOOR_PREAMBLE } from "@/lib/preambles";

export const dynamic = "force-dynamic";

/**
 * The docs store's front door for outside sessions: a minimal, stateless
 * MCP server over streamable HTTP, serving the same tool set the in-app
 * docs sessions get. Register it once at user level and any Claude session
 * on the machine can read and write the store:
 *
 *   claude mcp add --transport http --scope user docs http://localhost:2350/api/mcp
 *
 * 2350 ("afk" on a phone keypad) is the deployed instance — the one that is
 * always up. Point registrations there, not at a dev server's port.
 *
 * Behind the sign-in gate like every route (AFK-651): a client on this Mac
 * gets in as loopback, and one reaching afk over the tailnet must be afk's
 * user. Nothing mints a token for an off-Mac client yet.
 *
 * Stateless by design: every POST is a self-contained JSON-RPC message and
 * gets a JSON response (the spec allows JSON instead of an SSE stream). No
 * session ids, no server-initiated messages, single messages only — the
 * 2025-06-18 revision dropped batching.
 */

/**
 * Built once, not per request: the schema this route advertises for a tool
 * and the one it validates a call against are the same object (AFK-361).
 * The surface has no briefing, so its preamble is the server's
 * `instructions` (AFK-166).
 */
const docsTools = toolSet(
  "harness-docs",
  frontDoorTools(async () => await liveTodoIds()),
  FRONT_DOOR_PREAMBLE,
);

export async function POST(req: Request) {
  const message = await req.json().catch(() => null);
  const answer = await answerRpc(docsTools, message);
  return answer ? Response.json(answer) : new Response(null, { status: 202 });
}

// No server-initiated stream and no sessions to delete in a stateless server.
export function GET() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

export function DELETE() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
