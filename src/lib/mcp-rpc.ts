import { createHash } from "node:crypto";
import { z } from "zod";
import { STORED_LINE, viaCommand, type CallVia } from "./call-via";
import { callIdOf, withCallId } from "./call-id";
import { strictSchema, toolContent, type HarnessTool } from "./harness-tool";

/**
 * A minimal, stateless MCP server over streamable HTTP: one JSON-RPC message
 * in, one JSON response out, or null for a notification. No session ids, no
 * server-initiated messages, single messages only — the 2025-06-18 revision
 * dropped batching. A runner sends the CLI the one server-initiated message
 * there is, tools/list_changed, itself (AFK-783). `/api/mcp` serves the docs store's front door with it,
 * and `/api/runner/<id>/mcp/<server>` a session's own tools (AFK-659).
 */

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * Tools with their schemas built once, not per request: the schema served for
 * a tool and the one a call is validated against are the same object
 * (AFK-361), strict at every depth.
 */
export interface McpToolSet {
  name: string;
  tools: HarnessTool[];
  schemas: Map<string, z.ZodType>;
  /**
   * What `tools/list` answers, and a hash of it (AFK-783). A session's runner
   * remembers the version its CLI loaded, and where the server's differs —
   * an install changed a tool under a live session — it tells the CLI the
   * list changed, so the CLI loads it again.
   */
  listed: McpListedTool[];
  version: string;
  /**
   * What `initialize` answers as the server's `instructions`, where it has
   * any: the front door's preamble (AFK-166). Claude Code loads a server's
   * instructions at session start while it defers the tools themselves, so
   * this is the one text an outside session reads before it loads a tool.
   */
  instructions?: string;
}

export interface McpListedTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

export function toolSet(name: string, tools: HarnessTool[], instructions?: string): McpToolSet {
  const schemas = new Map(tools.map((t) => [t.name, strictSchema(t.schema)]));
  const listed = tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: z.toJSONSchema(schemas.get(t.name)!),
  }));
  const version = createHash("sha256").update(JSON.stringify(listed)).digest("hex").slice(0, 16);
  return { name, tools, schemas, listed, version, ...(instructions ? { instructions } : {}) };
}

/**
 * Said with a refused call, beside the tool's input schema as served now
 * (AFK-783). Claude Code keeps the definition it first sent for a tool for
 * the rest of the conversation, a resume included, whatever tools/list says
 * later, so a session that loaded a tool before an install changed it never
 * sees the new shape but in a refusal. It does pass the arguments through
 * unchecked, so it can call the shape it reads here.
 */
export const STALE_SCHEMA =
  "This tool's input schema as afk serves it now is below. Where your session loaded this tool before an afk install changed it, the schema you hold is the older one and stays so for this conversation: call the tool in this shape.";

type Rpc = { jsonrpc: "2.0"; id: unknown; result?: unknown; error?: { code: number; message: string } };

const result = (id: unknown, value: unknown): Rpc => ({ jsonrpc: "2.0", id, result: value });
const error = (id: unknown, code: number, message: string): Rpc => ({ jsonrpc: "2.0", id, error: { code, message } });

/** The answer to one message, or null where it is a notification and gets no body. */
export async function answerRpc(set: McpToolSet, message: unknown): Promise<Rpc | null> {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return error(null, -32700, "expected a single JSON-RPC message");
  }
  const { id, method, params } = message as { id?: unknown; method?: string; params?: Record<string, unknown> };
  // Notifications (and client responses) get no body back.
  if (id === undefined || id === null) return null;
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const protocolVersion =
        typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
      // `listChanged` is what makes the CLI act on a tools/list_changed
      // notification (AFK-783): without it, Claude Code ignores one.
      return result(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: set.name, version: "0.1.0" },
        ...(set.instructions ? { instructions: set.instructions } : {}),
      });
    }
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: set.listed });
    case "tools/call": {
      const tool = set.tools.find((t) => t.name === params?.name);
      if (!tool) return error(id, -32602, `unknown tool: ${params?.name}`);
      const parsed = set.schemas.get(tool.name)!.safeParse(params?.arguments ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => i.message).join("\n");
        const schema = set.listed.find((t) => t.name === tool.name)!.inputSchema;
        return error(id, -32602, `invalid arguments: ${issues}\n\n${STALE_SCHEMA}\n${JSON.stringify(schema)}`);
      }
      try {
        // A bare string is normalised to one text block, so every tool that
        // returns one is unchanged; `read_asset` returns its own blocks.
        // Held for the call's work as the CLI names it (AFK-10649): what it tells is heard at its result.
        return result(id, { content: toolContent(await withCallId(callIdOf(params), () => tool.run(parsed.data as never))) });
      } catch (e) {
        // Tool-level failures are results the model can react to, not protocol errors.
        return result(id, { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default:
      return error(id, -32601, `method not found: ${method}`);
  }
}

/**
 * The answer to one message sent through `afk-tool` (AFK-7504): run as a
 * call through the command, so nothing it does waits past a shell call,
 * and where it stored or handed something off, its result leads with
 * {@link STORED_LINE}, the line its transcript row reads.
 */
export async function answerCommand(set: McpToolSet, message: unknown): Promise<Rpc | null> {
  const via: CallVia = { stored: false };
  let answer: Rpc | null;
  try {
    answer = await viaCommand(() => answerRpc(set, message), via);
  } finally {
    // Answered: whatever it left running is no longer this call's.
    via.open = false;
  }
  const result = answer?.result as { content?: unknown[] } | undefined;
  if (!via.stored || !answer || !Array.isArray(result?.content)) return answer;
  return { ...answer, result: { ...result, content: [{ type: "text", text: STORED_LINE }, ...result.content] } };
}
