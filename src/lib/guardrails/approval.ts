import type { CanUseTool, HookCallbackMatcher, PreToolUseHookInput, Settings } from "@anthropic-ai/claude-agent-sdk";
import { afkOrigin } from "../afk-url";
import { CHECKOUT_GUARD_MATCHER, checkoutGuardVerdict } from "../checkout-guard";
import { denyListHooks, POD_ROOTS } from "./deny-list";
import { getProduct } from "../store/bound/products";
import { onHub } from "../hub";
import { SCHEDULED_PASS_DISALLOWED_TOOLS, SESSION_DISALLOWED_TOOLS } from "../domain/sessions";
import { isScheduledPassPrompt } from "./scheduled-pass";
import { afkRemoteUrl } from "../git-remote";
import { FIRST_PARTY_PINS } from "./cli-launch";

/**
 * How a session's CLI decides whether a call runs (AFK-1004, ADR 0081): its
 * permission mode, the settings and disallowed tools it is spawned with,
 * `canUseTool` and the hooks that refuse a call. Moved here out of
 * `session-manager.ts`, which every second landing touches, so a change to
 * how sessions are fenced is a change to this file, which afk's
 * `.afk/guardrails.yaml` holds for the Security lead's verdict.
 *
 * The session manager composes these into its query options; what a card
 * shows and how it is answered (`requestPermission`) stays its own.
 */

/**
 * Full bypass, for every session (AFK-1008, ADR 0098): no classifier and no
 * card. Every session a hub spawns runs in a cell's pod, and the dev server
 * runs only scripted ones (AFK-2282), so no session runs in auto mode
 * (AFK-1010). The boundary is the pod, run as a user that isn't
 * root, its credentials, which are placeholders the gateway swaps, and its
 * egress, which its product's allow-list holds. What still refuses a call is
 * afk's own hooks (`refusalHooks`): the checkout guard and the deny list.
 */
export const PERMISSION_MODE = "bypassPermissions" as const;

/**
 * Whether this afk's sessions run in cells: on a hub every one does, and
 * nowhere else does any (AFK-1008). The session manager picks its query
 * adapter by it, and the deny list follows from it. Decided here, in a guardrail file, so that a
 * change to it is held as the mode itself is.
 */
export function sessionsInCells(): boolean {
  return onHub();
}

/** The permission mode every session is spawned in. The SDK refuses bypass without its flag. */
export function permissionOptions(): { permissionMode: typeof PERMISSION_MODE; allowDangerouslySkipPermissions: true } {
  return { permissionMode: PERMISSION_MODE, allowDangerouslySkipPermissions: true };
}

/** Tools that never need a human decision. */
export const AUTO_ALLOWED = new Set([
  "Read",
  "Glob",
  "Grep",
  "TodoWrite",
  "WebFetch",
  "WebSearch",
]);

/**
 * A spec as a scheduled pass runs it (AFK-747, AFK-1906): without the tools
 * that hand work to a subagent, where the session's first prompt is a
 * scheduled pass's wake.
 * Any other spec comes back as it was. Applied where a product session is
 * started and where one is relaunched, so a pass its answers revive is
 * still guarded.
 */
export function scheduledPassGuarded<S extends object>(
  spec: S & { disallowedTools?: readonly string[] },
  firstPrompt: string | undefined,
): S & { disallowedTools?: readonly string[] } {
  return isScheduledPassPrompt(firstPrompt)
    ? { ...spec, disallowedTools: [...(spec.disallowedTools ?? []), ...SCHEDULED_PASS_DISALLOWED_TOOLS] }
    : spec;
}

/** What a session is spawned without: its spec's own, and what every session goes without. */
export function disallowedToolsFor(spec: { disallowedTools?: readonly string[] }): string[] {
  return [...new Set([...(spec.disallowedTools ?? []), ...SESSION_DISALLOWED_TOOLS])];
}

/** The 1M models a session compacts at their whole window (AFK-15171). */
const WHOLE_WINDOW = Object.fromEntries(Object.values(FIRST_PARTY_PINS).map((model) => [model, { autoCompactWindow: 1_000_000 }]));

/**
 * The inline settings a session's CLI is spawned with.
 *
 * `enableArtifact: false`, for every session (AFK-850): a session draws with
 * `afk:design` and publishes to afk, so nothing it makes lands on claude.ai
 * and nothing it draws needs a Claude subscription. Leaving the setting out
 * is not enough: CLI 2.1.358 at afk's `claude-vscode` entrypoint lists the
 * Artifact tool and the `artifact-diagramming` skill without it, and `false`
 * takes both away (probed 29 Dec 2026, AFK-15171; 2.1.296 listed
 * ArtifactComments and ArtifactData too).
 *
 * `modelSettings` keeps each 1M model afk's aliases are pinned to
 * (`FIRST_PARTY_PINS` in cli-launch.ts) compacting at its whole window,
 * as CLI 2.1.296 did: from SDK 0.3.334 the CLI's default is near 400K
 * (AFK-15171). On 2.1.296, contexts afk compacted before a rest reached
 * 884K over the 30 days to 29 Dec 2026 with no compaction of the CLI's own.
 *
 * Built as an object, and handed to the CLI as a file just before it spawns
 * (`settings-file.ts`, AFK-671).
 */
export function sessionSettings(memoryDir?: string | null): Settings {
  const settings: Settings = { enableArtifact: false, modelSettings: WHOLE_WINDOW };
  // Its product's memory, or its client's, rather than the folder keyed by
  // this machine's path to its cwd (AFK-657). The runner reads it back off
  // these settings to know what to sync.
  if (memoryDir) settings.autoMemoryDirectory = memoryDir;
  return settings;
}

/** What `canUseTool` asks of the live session it decides for. */
export interface ApprovalSession {
  /** Prefixes of tools this session's spec allows without a card. */
  autoAllowToolPrefixes: string[];
  declined(toolName: string, reason: string | null): Promise<void>;
}

/**
 * Why Claude Code's own prompt is declined (AFK-4925). Bypass
 * leaves the CLI a few checks of its own, such as the one for a `sh -c`
 * script it could not check for dangerous removals, and nothing in a cell
 * asks a person before a call (AFK-1008): the pod is the boundary, and the
 * deny list refuses what it doesn't stop. So the words carry the CLI's
 * reason and the way round it rather than a card.
 */
export function cellDecline(reason: string | undefined): string {
  const why = reason?.trim() ? ` Claude Code's reason: ${reason.trim()}` : "";
  return (
    `Declined without asking: nothing asks a person before a call, and this is Claude Code's own check, which bypass does not skip.${why} ` +
    "For a shell -c script it could not check, name every rm target literally, or write the script to a file under $AFK_SCRATCH and run it with `sh <file>`. " +
    "Otherwise route round the check, or, if you need exactly this call, ask with ask_questions, naming the exact command and what it touches."
  );
}

/**
 * The SDK's `canUseTool` for a session. Under bypass only Claude Code's own
 * checks reach it, and each is declined at once with no card (AFK-4925);
 * afk's own cards open from their handlers.
 */
export function canUseToolFor(session: ApprovalSession): CanUseTool {
  return async (toolName, input, { decisionReason }) => {
    if (AUTO_ALLOWED.has(toolName) || session.autoAllowToolPrefixes.some((p) => toolName.startsWith(p))) {
      return { behavior: "allow", updatedInput: input };
    }
    await session.declined(toolName, decisionReason ?? null);
    return { behavior: "deny", message: cellDecline(decisionReason) };
  };
}

/**
 * Why a Kiro session's call to a tool it is spawned without is refused
 * (AFK-10256), as the note its next turn reads: a scheduled pass's subagent
 * tools, `AskUserQuestion`, or another its spec names. Every seat may hear
 * it, so it names no tool some seat isn't served.
 */
export function acpDisallowedWhy(toolName: string): string {
  if (SCHEDULED_PASS_DISALLOWED_TOOLS.includes(toolName)) {
    return "Subagents aren't served on a scheduled pass: walk the work yourself, in this session.";
  }
  if (SESSION_DISALLOWED_TOOLS.includes(toolName)) {
    return `${toolName} isn't served on any afk session.`;
  }
  return `${toolName} isn't served on this session.`;
}

/**
 * The server's answer to each call of a session on an ACP engine, a Kiro
 * account's (AFK-6741, AFK-6743). Its autopilot is off, so every call
 * reaches afk as a permission request, where Claude Code's bypass asks about
 * none. By the time one gets here the runner has run the session's
 * `PreToolUse` hooks on it (`acp-hooks.ts`): the checkout guard, the deny
 * list and the rest of `refusalHooks`, as under Claude Code. So it is
 * allowed, as bypass would run it, unless it is a tool the session is
 * spawned without (`disallowedToolsFor`), which Claude Code is handed as
 * `disallowedTools` and kiro-cli has no slot for (AFK-10256). The call
 * arrives under its afk name, so Kiro's `invoke_sub_agent` is `Agent`.
 * Where the spec names the only tools it may call (a click op's driver,
 * AFK-10220), anything else is refused too, a built-in kiro-cli maps to no
 * afk name included, as Claude Code is handed no tool beyond them.
 */
export function acpCanUseToolFor(spec: { disallowedTools?: readonly string[]; onlyTools?: readonly string[] }): CanUseTool {
  const disallowed = new Set(disallowedToolsFor(spec));
  const only = spec.onlyTools;
  return async (toolName, input) => {
    if (disallowed.has(toolName)) return { behavior: "deny", message: acpDisallowedWhy(toolName) };
    if (only && !only.some((t) => (t.endsWith("__") ? toolName.startsWith(t) : toolName === t))) return { behavior: "deny", message: `${toolName} isn't served on this session.` };
    return { behavior: "allow", updatedInput: input };
  };
}

/**
 * The PreToolUse hooks that refuse a call. No session's own work belongs in
 * a shared checkout, at any altitude (AFK-353): landing touches one only
 * through git commands, never through an edit, so refusing here costs
 * nothing legitimate. This is a guard, not a wall — a session can also make
 * file changes through Bash (sed, a heredoc, a short
 * script), which routes straight past a hook on the edit tools. Recorded
 * rather than closed; see AFK-353.
 */
export function refusalHooks(session: { productId(): Promise<string | null>; name?: string }, inCell = sessionsInCells()): HookCallbackMatcher[] {
  return [
    {
      matcher: CHECKOUT_GUARD_MATCHER,
      hooks: [
        async (input) => {
          const pre = input as PreToolUseHookInput;
          const productId = await session.productId();
          const product = productId ? await getProduct(productId) : null;
          if (!product) return { continue: true };
          const origin = afkOrigin();
          const reason = checkoutGuardVerdict(
            pre.tool_name,
            pre.tool_input,
            pre.cwd,
            [...product.repos, ...product.archivedRepos],
            (repo) => (origin ? afkRemoteUrl(origin, product.slug, repo.name) : null),
          );
          if (!reason) return { continue: true };
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          };
        },
      ],
    },
    // In a cell nothing asks before a call, so afk's deny list refuses what
    // the pod doesn't stop (AFK-1008, `deny-list.ts`).
    ...(inCell ? denyListHooks({ ...POD_ROOTS, name: session.name }) : []),
  ];
}
