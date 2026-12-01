/**
 * A shell call to `afk-tool` read as the harness call it stands for
 * (AFK-7503, part 2 of AFK-7460's plan). A session reaching afk's tools by
 * command makes a `Bash` call (`run_command` on Kiro, which `mapKiroTool`
 * names `Bash`) whose command is `afk-tool <tool>` with its input as one JSON
 * object in a quoted heredoc. Read where afk first takes the call, as
 * `mcp__harness__<tool>` with that object as its input, every reader keyed
 * on a harness tool's name reads it as the same call made over MCP: the
 * session screen's rows and cards, published designs and the decisions
 * strip, turn ends and `DISCHARGING_TOOLS`, the rest verdict, rule
 * compliance, the store's reads by tool name and the SIEM export.
 *
 * What counts as a call is `afkToolCall`'s shape, the one the Bash hooks
 * read (AFK-7505). On top of it, a harness call is a tool other than `list`
 * or `help`, with no further word, and a heredoc holding one JSON object.
 * Anything else, `afk-tool list` and `afk-tool help <tool>` among it, stays
 * the shell call it is.
 *
 * A browser tool, `browser_<tool>`, which a Kiro session reaches the same
 * way from the browser its runner hosts (AFK-10252), reads as
 * `mcp__playwright__browser_<tool>`, so the Playwright hold and the screen's
 * browser rows read it as the MCP call it stands for. No harness tool's name
 * starts `browser_`.
 *
 * The mapped block keeps `via: "afk-tool"`, so the record still says the
 * call came through the shell.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping, through `kiro-tools.ts`.
 */

import { afkToolCall } from "./afk-tool-call.ts";

/** What a mapped `tool_use` block carries to say it came through the shell: `VIA_COMMAND` in `runner-protocol.ts`. */
export const VIA_AFK_TOOL = "afk-tool";

/** afk-tool's own forms, which name no harness tool. */
const OWN_FORMS = new Set(["list", "help"]);

/** A browser tool's name as `afk-tool list` gives it: the session's Playwright server's, not afk's. */
const BROWSER_TOOL = /^browser_/;

/** A harness tool's name as `afk-tool list` gives it. */
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

/** The harness call a shell command stands for, or null where it is not one. */
export function harnessCallOf(command: unknown): { name: string; input: Record<string, unknown> } | null {
  if (typeof command !== "string") return null;
  const call = afkToolCall(command);
  if (!call || call.args.length !== 1 || call.body === null) return null;
  const [tool] = call.args;
  if (OWN_FORMS.has(tool) || !TOOL_NAME.test(tool)) return null;
  let input: unknown;
  try {
    input = JSON.parse(call.body);
  } catch {
    return null;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  return { name: `mcp__${BROWSER_TOOL.test(tool) ? "playwright" : "harness"}__${tool}`, input: input as Record<string, unknown> };
}

/** A `tool_use` block as the harness call it stands for: the block itself where it stands for none. */
export function harnessBlock<B>(block: B): B {
  if (!isRecord(block) || block.type !== "tool_use" || block.name !== "Bash" || !isRecord(block.input)) return block;
  const call = harnessCallOf(block.input.command);
  return call ? ({ ...block, name: call.name, input: call.input, via: VIA_AFK_TOOL } as B) : block;
}

/**
 * An SDK message with each `afk-tool` call in it read as its harness call: an
 * assistant message's `tool_use` blocks. The message itself where nothing
 * changes, and a copy otherwise.
 */
export function withHarnessCalls<M>(message: M): M {
  if (!isRecord(message) || message.type !== "assistant") return message;
  const inner = message.message;
  if (!isRecord(inner) || !Array.isArray(inner.content)) return message;
  const content = inner.content.map(harnessBlock);
  if (content.every((b, i) => b === (inner.content as unknown[])[i])) return message;
  return { ...message, message: { ...inner, content } } as M;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
