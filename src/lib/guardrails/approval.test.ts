import { describe, expect, it, vi } from "vitest";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { acpCanUseToolFor, canUseToolFor, disallowedToolsFor, scheduledPassGuarded, type ApprovalSession } from "./approval";
import { SCHEDULED_PASS_TASK } from "./scheduled-pass";
import { SCHEDULED_PASS_DISALLOWED_TOOLS, SESSION_DISALLOWED_TOOLS } from "../domain/sessions";
import { COMMAND_TOOL, OPS_POLICY_TOOL, QUESTIONS_TOOL } from "../transcript";

/** The Bash call Verify AFK-4610 round 1 sent to a card, 4 Nov 2026. */
const VERIFY_COMMAND =
  'cd $AFK_SCRATCH/afk && nproc; pids=""; for i in 1 2 3 4 5 6; do (timeout 300 sh -c \'while :; do :; done\') & pids="$pids $!"; done; for n in 1 2 3; do timeout 200 pnpm vitest run --retry=0 src/app/api/release/press.test.ts 2>&1 | grep -E "Tests |FAIL|AssertionError" | head -5; done; kill $pids 2>/dev/null; true';
const SHELL_C_REASON = "This shell -c script runs rm and could not be checked";

function session(over: Partial<ApprovalSession> = {}) {
  const s = {
    autoAllowToolPrefixes: ["mcp__harness__"],
    declined: vi.fn(async () => {}),
    ...over,
  };
  return s;
}

const ask = async (s: ApprovalSession, toolName: string, input: Record<string, unknown>, reason?: string) =>
  (await canUseToolFor(s)(toolName, input, { decisionReason: reason, signal: new AbortController().signal, suggestions: [], toolUseID: "t1" } as never)) as PermissionResult;

describe("canUseToolFor (AFK-4925)", () => {
  it("declines Claude Code's shell -c check at once, with no card, and records the decline", async () => {
    const s = session();
    const r = await ask(s, "Bash", { command: VERIFY_COMMAND }, SHELL_C_REASON);
    expect(r.behavior).toBe("deny");
    expect(s.declined).toHaveBeenCalledWith("Bash", SHELL_C_REASON);
  });

  it("gives Claude Code's reason and the way through", async () => {
    const r = await ask(session(), "Bash", { command: VERIFY_COMMAND }, SHELL_C_REASON);
    const message = (r as { message: string }).message;
    expect(message).toContain(SHELL_C_REASON);
    expect(message).toContain("name every rm target literally");
    expect(message).toContain("$AFK_SCRATCH");
    expect(message).toContain("sh <file>");
  });

  it("declines with no reason given, and says so without one", async () => {
    const r = await ask(session(), "Bash", { command: "ls" });
    expect(r.behavior).toBe("deny");
    expect((r as { message: string }).message).not.toContain("Claude Code's reason");
  });

  it("lets afk's own card tools through to the handlers that open their cards", async () => {
    for (const tool of [QUESTIONS_TOOL, COMMAND_TOOL, OPS_POLICY_TOOL, "mcp__harness__deliver"]) {
      const s = session();
      const r = await ask(s, tool, { x: 1 });
      expect(r).toEqual({ behavior: "allow", updatedInput: { x: 1 } });
      expect(s.declined).not.toHaveBeenCalled();
    }
  });
});

describe("acpCanUseToolFor, a Kiro session's tools (AFK-10256)", () => {
  const pass = scheduledPassGuarded({}, SCHEDULED_PASS_TASK.architecture);
  const exploration = scheduledPassGuarded({}, "Explore what the local sample leaves off.");
  const answer = async (spec: { disallowedTools?: readonly string[] }, toolName: string) =>
    (await acpCanUseToolFor(spec)(toolName, { x: 1 }, { signal: new AbortController().signal, suggestions: [], toolUseID: "t1" } as never)) as PermissionResult;

  it("refuses a scheduled pass every tool Claude Code is handed as disallowedTools, saying subagents aren't served", async () => {
    expect(disallowedToolsFor(pass)).toEqual(expect.arrayContaining([...SCHEDULED_PASS_DISALLOWED_TOOLS, ...SESSION_DISALLOWED_TOOLS]));
    for (const tool of SCHEDULED_PASS_DISALLOWED_TOOLS) {
      const r = await answer(pass, tool);
      expect(r.behavior).toBe("deny");
      expect((r as { message: string }).message).toContain("Subagents aren't served on a scheduled pass");
    }
  });

  it("refuses every session AskUserQuestion, in words that hold for every seat", async () => {
    for (const spec of [pass, exploration]) {
      expect(await answer(spec, "AskUserQuestion")).toEqual({ behavior: "deny", message: "AskUserQuestion isn't served on any afk session." });
    }
  });

  it("lets a session that isn't a scheduled pass start a subagent, and lets every other call through as it was", async () => {
    expect(await answer(exploration, "Agent")).toEqual({ behavior: "allow", updatedInput: { x: 1 } });
    for (const tool of ["Bash", "Write", "mcp__harness__read_todo"]) expect(await answer(pass, tool)).toEqual({ behavior: "allow", updatedInput: { x: 1 } });
  });

  it("refuses a tool another spec names, in words of its own", async () => {
    const r = await answer({ disallowedTools: ["WebSearch"] }, "WebSearch");
    expect(r).toEqual({ behavior: "deny", message: "WebSearch isn't served on this session." });
  });
});
