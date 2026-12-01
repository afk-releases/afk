import type { HookCallbackMatcher, PostToolUseFailureHookInput } from "@anthropic-ai/claude-agent-sdk";
import { servedTools } from "./docs-mcp";

/**
 * What a pod session reads when its cell's egress gateway refuses a WebFetch
 * (AFK-3970). The gateway refuses the CONNECT with a 403 whose body says how
 * to reach the host, but the CLI drops that body and reports only "proxy
 * refused the connection", so a PostToolUseFailure hook says it beside the
 * error instead.
 */

/** The CLI's whole error for a CONNECT its proxy refused (Claude Code 2.1). */
export const PROXY_REFUSED = "proxy refused the connection";

/**
 * The same refusal as a Kiro session's `web_fetch` fails with (AFK-6743):
 * kiro-cli's v3 engine fetches with node's undici, which says a refused
 * CONNECT as "Proxy response (403) !== 200 when HTTP Tunneling". Read from
 * undici's source rather than a trace of kiro-cli: AFK-6744's live proof is
 * the first to see one.
 */
const KIRO_PROXY_REFUSED = /Proxy response \(403\) !== 200 when HTTP Tunneling/;

/** The harness tools a session's MCP servers serve it, by name. */
export function servedNames(servers: Record<string, unknown> | undefined): Set<string> {
  const names = new Set<string>();
  for (const server of Object.values(servers ?? {})) {
    if (server && typeof server === "object") for (const t of servedTools(server) ?? []) names.add(t.name);
  }
  return names;
}

/**
 * The line to add beside a failed WebFetch, naming only the ways on that the
 * session's seat is served, or null where the failure is not the gateway's
 * refusal: any other error, or a URL with no host to name.
 */
export function webFetchRefusalNote(error: unknown, input: unknown, served: ReadonlySet<string>): string | null {
  if (typeof error !== "string" || (error.trim() !== PROXY_REFUSED && !KIRO_PROXY_REFUSED.test(error))) return null;
  const url = (input as { url?: unknown } | null | undefined)?.url;
  let host: string;
  try {
    host = new URL(String(url)).host;
  } catch {
    return null;
  }
  if (!host) return null;
  const research = served.has("research");
  const egress = served.has("set_egress");
  const on =
    research && egress
      ? " Read it through the research tool (`mcp__harness__research`), or ask for it with `set_egress`."
      : research
        ? " Read it through the research tool (`mcp__harness__research`)."
        : egress
          ? " Ask for it with `set_egress`."
          : "";
  return `afk: the cell's egress gateway refused ${host}: it is not on this session's allow-list.${on}`;
}

/** The PostToolUseFailure hook that adds the note, in a pod session alone: elsewhere no gateway stands between WebFetch and the web. */
export function webFetchRefusalHooks(inPod: () => boolean, served: ReadonlySet<string>): HookCallbackMatcher[] {
  return [
    {
      matcher: "^WebFetch$",
      hooks: [
        async (input) => {
          const failed = input as PostToolUseFailureHookInput;
          const note = inPod() ? webFetchRefusalNote(failed.error, failed.tool_input, served) : null;
          if (!note) return { continue: true };
          return { continue: true, hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: note } };
        },
      ],
    },
  ];
}
