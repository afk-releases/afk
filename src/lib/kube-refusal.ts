import type { HookCallbackMatcher, PostToolUseFailureHookInput, PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { isAfkToolCall } from "./guardrails/afk-tool-call";

/**
 * What a Do reads when kubectl refuses its session identity a read
 * (AFK-7439). In the week to 15 Nov 2026, eleven Dos' questions woke the ops
 * manager over a refused read: four were reads in a namespace the Do writes
 * in, which it binds to itself with `deploy/cell/sessions-kube-read.sh`, and
 * seven were reads the ops manager's identity is refused too, which only a
 * person's command makes. So a hook says which, beside the refusal, rather
 * than every Do's briefing carrying it.
 */

/** kubectl's refusal of a session identity (AFK-1933), at the cluster scope or in a namespace. */
const FORBIDDEN =
  /User "system:serviceaccount:[^:"]+:(afk-session-[^"]+)" cannot (\S+) resource "([^"]+)"(?: in API group "[^"]*")? (?:in the namespace "([^"]+)"|at the cluster scope)/;

/**
 * Reads seen refused to the ops manager's identity as well as a Do's, in the
 * week AFK-7388 read: a node's stats through `nodes/proxy` (AFK-2766), and
 * anything in the namespace of the hub's sandbox controller (AFK-3741,
 * AFK-3161). Only these are named as the ops manager's refusal too:
 * elsewhere its identity reads some things a Do's doesn't, such as afk-pg's
 * Cluster by name.
 */
const BOTH_REFUSED_RESOURCES = ["nodes/proxy"];
const BOTH_REFUSED_NAMESPACES = ["agent-sandbox-system"];

/** A kubectl context no kubeconfig of the session holds: staging's, for one, which no session reaches (AFK-6584, AFK-6989). */
const NO_CONTEXT = /context was not found for specified context: (\S+)|context "([^"]+)" does not exist/;

const COMMAND = "place a `request_command` for the person yourself rather than asking the ops manager";

/** The context a command names, or a placeholder. */
function contextOf(command: unknown): string {
  const named = typeof command === "string" ? /--context[= ](\S+)/.exec(command) : null;
  return named ? named[1].replace(/^["']|["']$/g, "") : "<context>";
}

/**
 * The line to add beside a Bash call's output, or null where it holds no
 * refusal of a session identity's read and no missing context. An
 * `afk-tool` call's output is a tool's answer, never kubectl's (AFK-7505).
 */
export function kubeRefusalNote(output: string, command: unknown): string | null {
  if (isAfkToolCall(command)) return null;
  const refused = FORBIDDEN.exec(output);
  if (refused) {
    const [, identity, verb, resource, namespace] = refused;
    const what = `kubectl refused ${identity} \`${verb} ${resource}\` ${namespace ? `in namespace ${namespace}` : "at the cluster scope"}`;
    if (BOTH_REFUSED_RESOURCES.includes(resource) || (namespace && BOTH_REFUSED_NAMESPACES.includes(namespace))) {
      return `afk: ${what}. The ops manager's identity is refused this read too, so ${COMMAND}.`;
    }
    if (namespace) {
      return `afk: ${what}. Where you write in ${namespace}, as in your own copy's environment or a namespace you made, the read is yours to bind: run afk's \`deploy/cell/sessions-kube-read.sh ${contextOf(command)} ${namespace}\` and read again. Elsewhere, ${COMMAND}, unless the ops manager's identity is known to read it.`;
    }
    return `afk: ${what}, where a session's identity reads only cluster-scoped kinds. ${COMMAND[0].toUpperCase()}${COMMAND.slice(1)}, unless the ops manager's identity is known to read it.`;
  }
  const missing = NO_CONTEXT.exec(output);
  if (missing) {
    const context = missing[1] ?? missing[2];
    return `afk: no kubeconfig of this session holds context ${context}. A cluster no session's credential reaches, such as staging's, the ops manager's doesn't reach either, so ${COMMAND}.`;
  }
  return null;
}

/** A Bash call's output as the hook gets it: a failure's error, or a result's stdout and stderr. */
function outputOf(response: unknown): string {
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object") return "";
  const { stdout, stderr } = response as { stdout?: unknown; stderr?: unknown };
  return [stdout, stderr].filter((s): s is string => typeof s === "string").join("\n");
}

/** The hooks that add the note beside a Do's Bash call, whether kubectl's exit failed the call or a pipe swallowed it. */
export function kubeRefusalHooks(isDo: boolean): { PostToolUse: HookCallbackMatcher[]; PostToolUseFailure: HookCallbackMatcher[] } {
  if (!isDo) return { PostToolUse: [], PostToolUseFailure: [] };
  const command = (input: unknown) => (input as { command?: unknown } | null | undefined)?.command;
  return {
    PostToolUse: [
      {
        matcher: "^Bash$",
        hooks: [
          async (input) => {
            const done = input as PostToolUseHookInput;
            const note = kubeRefusalNote(outputOf(done.tool_response), command(done.tool_input));
            if (!note) return { continue: true };
            return { continue: true, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: note } };
          },
        ],
      },
    ],
    PostToolUseFailure: [
      {
        matcher: "^Bash$",
        hooks: [
          async (input) => {
            const failed = input as PostToolUseFailureHookInput;
            const note = kubeRefusalNote(outputOf(failed.error), command(failed.tool_input));
            if (!note) return { continue: true };
            return { continue: true, hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: note } };
          },
        ],
      },
    ],
  };
}
