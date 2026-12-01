import type { z } from "zod";
import { strictSchema, toolContent, type HarnessTool } from "./harness-tool";

/**
 * The MCP plumbing for an in-app session: turn a list of HarnessTools into an
 * in-process SDK server. Tool failures come back as MCP errors, not thrown,
 * so the agent can correct course. `harness-mcp.ts` uses the same `serve` for
 * the product surface. The SDK loads here, when a server is made, so a file that
 * never makes one never loads it (AFK-2346).
 */
export async function serve(tools: HarnessTool[], name = "harness") {
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk");
  const server = createSdkMcpServer({
    name,
    version: "0.1.0",
    tools: tools.map((t) =>
      tool(
        t.name,
        t.description,
        // `tool()`'s third argument is typed as a raw shape, but it is
        // stored verbatim as the registered tool's `inputSchema` — nothing
        // reads it as a shape rather than a schema. Handing it the object
        // `strictSchema` already built is how the schema this advertises and
        // the one that validates a call stay the same object (AFK-361); a
        // second construction here, even an equivalent one, is exactly the
        // drift that risks a served schema and an enforced one disagreeing.
        strictSchema(t.schema) as unknown as z.ZodRawShape,
        async (args) => {
          try {
            // A tool that returns a string gets the one text block it always
            // got; `read_asset` returns the blocks itself, so a picture reaches
            // the model as a picture rather than as prose about one.
            const content = toolContent(await t.run(args as never));
            return { content } as { content: { type: "text"; text: string }[] };
          } catch (e) {
            return {
              content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
              isError: true,
            };
          }
        },
      ),
    ),
  });
  served.set(server, tools);
  return server;
}

/**
 * The tools behind each server `serve` made. A session in a runner (AFK-659)
 * cannot hold an in-process server, so its tools are served over HTTP
 * instead, from the same list. On `globalThis`, since the harness server is
 * made by a copy of this module loaded at its call (AFK-2380), which need not
 * be the copy a caller of `servedTools` holds.
 */
const served = ((globalThis as { __afkServedTools?: WeakMap<object, HarnessTool[]> }).__afkServedTools ??= new WeakMap());

/** The tools `serve` put behind this server, or null where it did not make it. */
export function servedTools(server: object): HarnessTool[] | null {
  return served.get(server) ?? null;
}
