import { describe, expect, it } from "vitest";
import { CHECKOUT_GUARD_MATCHER, checkoutGuardVerdict } from "../checkout-guard";
import { mapKiroTool } from "../kiro-tools";
import { AcpHooks, hookMatches, type AcpHookTable } from "./acp-hooks";
import { denyListHooks } from "./deny-list";

/**
 * afk's hooks as a Kiro session's runner runs them (AFK-6743): the gate in
 * the permission answer, and the notes that wait for the next turn.
 */

const ROOTS = { home: "/afk-disk/home", scratch: "/afk-disk/scratch" };

function hooksOf(table: AcpHookTable, log: string[] = []) {
  return new AcpHooks({ hooks: table, cwd: "/afk-disk/home/work", sessionId: () => "sess_1", signal: new AbortController().signal, log: (...a) => log.push(a.join(" ")) });
}

describe("hookMatches", () => {
  it("reads a matcher as Claude Code does", () => {
    expect(hookMatches(undefined, "Bash")).toBe(true);
    expect(hookMatches("*", "Bash")).toBe(true);
    expect(hookMatches("Bash", "Bash")).toBe(true);
    expect(hookMatches("Edit|Write", "Write")).toBe(true);
    expect(hookMatches("Edit|Write", "WriteMore")).toBe(false);
    expect(hookMatches("^mcp__playwright__", "mcp__playwright__browser_click")).toBe(true);
    expect(hookMatches("^Bash$", "run_command")).toBe(false);
    expect(hookMatches("([", "Bash")).toBe(false);
  });
});

describe("AcpHooks", () => {
  it("refuses a shell command on the deny list under Kiro's names as well as Claude Code's", async () => {
    const hooks = hooksOf({ PreToolUse: denyListHooks(ROOTS) as unknown as AcpHookTable["PreToolUse"] });
    for (const name of ["Bash", "run_command", "execute_bash"]) {
      expect(await hooks.gate(name, { command: "rm -rf ~" }, "t1")).toMatch(/^afk's deny list refused this/);
      expect(await hooks.gate(name, { command: "rm -rf ./build" }, "t2")).toBeNull();
    }
    const notes = hooks.takeNotes()!;
    expect(notes.match(/afk refused your/g)).toHaveLength(3);
    expect(notes).toContain("afk refused your run_command call");
    expect(hooks.takeNotes()).toBeNull();
  });

  it("refuses a write into a shared checkout under Kiro's names, reading its path", () => {
    const repos = [{ name: "shop", localPath: "/srv/shop" }] as never;
    expect(new RegExp(CHECKOUT_GUARD_MATCHER).test("fs_write")).toBe(true);
    expect(new RegExp(CHECKOUT_GUARD_MATCHER).test("str_replace")).toBe(true);
    expect(checkoutGuardVerdict("fs_write", { path: "/srv/shop/a.ts", text: "x" }, "/w", repos)).toContain("/srv/shop");
    expect(checkoutGuardVerdict("str_replace", { path: "/srv/shop/a.ts", oldStr: "a", newStr: "b" }, "/w", repos)).toContain("/srv/shop");
    expect(checkoutGuardVerdict("fs_append", { path: "/w/a.ts", text: "x" }, "/w", repos)).toBeNull();
    // As the runner maps it, the same call is Write with file_path.
    const mapped = mapKiroTool({ toolCallId: "c1", title: "Write File", rawInput: { path: "/srv/shop/a.ts", text: "x" } });
    expect(checkoutGuardVerdict(mapped.name, mapped.input, "/w", repos)).toContain("/srv/shop");
  });

  it("names an MCP call by its server and tool where its permission request names it", () => {
    expect(mapKiroTool({ toolCallId: "c1", toolId: "playwright/browser_click", rawInput: {} }).name).toBe("mcp__playwright__browser_click");
    expect(mapKiroTool({ toolCallId: "c1", toolId: "run_command", rawInput: { command: "ls" } }).name).toBe("Bash");
  });

  it("keeps each hook's context, and a refusal's reason, for the next turn", async () => {
    const hooks = hooksOf({
      PreToolUse: [
        { matcher: "^Bash$", hooks: [async () => ({ continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Your simulator was booted again." } })] },
        { matcher: "^Bash$", hooks: [async () => ({ decision: "block", reason: "blocked the old way" })] },
      ],
    });
    expect(await hooks.gate("Bash", { command: "idb ui tap 1 1" }, "t1")).toBe("blocked the old way");
    const notes = hooks.takeNotes()!;
    expect(notes).toContain("Your simulator was booted again.");
    expect(notes).toContain("afk refused your Bash call, so it didn't run. Its reason:\nblocked the old way");
  });

  it("lets a call through where a hook throws or outlasts its timeout, and says so in the log", async () => {
    const log: string[] = [];
    const hooks = hooksOf(
      {
        PreToolUse: [
          { matcher: "Bash", hooks: [async () => { throw new Error("server away"); }] },
          { matcher: "Bash", timeout: 0.05, hooks: [() => new Promise(() => {})] },
        ],
      },
      log,
    );
    expect(await hooks.gate("Bash", { command: "ls" }, "t1")).toBeNull();
    expect(log.join("\n")).toContain("failed, let through: server away");
    expect(log.join("\n")).toContain("didn't answer within 0.05 s");
  });

  it("can't change a call's input, and says so", async () => {
    const log: string[] = [];
    const hooks = hooksOf({ PreToolUse: [{ hooks: [async () => ({ continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { to: "x" } } })] }] }, log);
    expect(await hooks.gate("SendMessage", { to: "y" }, "t1")).toBeNull();
    expect(log.join("\n")).toContain("the call runs as Kiro sent it");
  });

  it("tells PostToolUse and PostToolUseFailure what they read", async () => {
    const seen: Record<string, unknown>[] = [];
    const hooks = hooksOf({
      PostToolUse: [{ matcher: "^Edit$", hooks: [async (input) => (seen.push(input), { continue: true })] }],
      PostToolUseFailure: [{ matcher: "^WebFetch$", hooks: [async (input) => (seen.push(input), { continue: true })] }],
    });
    await hooks.ended("Edit", { file_path: "/w/a" }, "t1", { ok: true, response: "done" });
    await hooks.ended("WebFetch", { url: "https://x.test" }, "t2", { ok: false, error: "refused" });
    await hooks.ended("Read", { file_path: "/w/a" }, "t3", { ok: true, response: "x" });
    expect(seen).toEqual([
      expect.objectContaining({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_response: "done", cwd: "/afk-disk/home/work", session_id: "sess_1" }),
      expect.objectContaining({ hook_event_name: "PostToolUseFailure", tool_name: "WebFetch", tool_input: { url: "https://x.test" }, error: "refused" }),
    ]);
  });
});
