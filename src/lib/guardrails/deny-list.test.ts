import type { PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { POD, podLaunch } from "../cells/pod-boot";
import { DENY_LIST_TOOLS, denyListHooks, denyListVerdict, POD_ROOTS, resolveTarget, simpleCommands } from "./deny-list";

const cwd = "/afk-disk/workspace";
const verdict = (command: string, at = cwd) => denyListVerdict(command, at, POD_ROOTS);

describe("afk's deny list", () => {
  it("refuses a recursive delete of where the session stands", () => {
    for (const command of [
      "rm -rf .",
      "rm -rf ./",
      "rm -r -f /afk-disk/workspace",
      "rm --recursive --force $PWD",
      "rm -rf ..",
      "rm -rf /",
      "rm -Rf ~",
      "rm -rf $HOME",
      'rm -rf "${AFK_SCRATCH}"',
      "rm -rf /afk-disk/scratch/",
      "rm -rf ./*",
      "rm -rf *",
      "rm -rf $AFK_SCRATCH/*",
      "find . -delete",
      "find /afk-disk -maxdepth 3 -delete",
      "cd /tmp && rm -rf /afk-disk",
      "true; sudo rm -rf /",
      "bash -c 'rm -rf .'",
      "FOO=1 env rm -rf ~/",
    ]) {
      expect(verdict(command), command).toMatch(/^afk's deny list refused this/);
    }
  });

  /* AFK-7668: timeout, nice, stdbuf and ionice run the command after them, and
     a prefix's option value (`sudo -u root`) is not the command. */
  it("reads past timeout, nice, stdbuf and ionice, and a prefix option's value", () => {
    for (const command of [
      "timeout 10 rm -rf ~",
      "timeout -s KILL 5 rm -rf .",
      "timeout --signal=KILL -k 5 30s rm -rf .",
      "timeout --kill-after 5 --preserve-status 1m pkill node",
      "nice -n 5 pkill node",
      "nice -5 rm -rf ~",
      "nice --adjustment 5 pkill node",
      "stdbuf -oL -e 0 rm -rf .",
      "stdbuf -o L pkill node",
      "ionice -c 3 -n 7 rm -rf .",
      "ionice -c2 nice -n 19 timeout 10 pkill node",
      "sudo -u root rm -rf .",
      "sudo -Eu root rm -rf .",
      "sudo -uroot rm -rf .",
      "sudo --user root rm -rf .",
      "env -u FOO rm -rf .",
      "env -- rm -rf .",
    ]) {
      expect(verdict(command), command).toMatch(/^afk's deny list refused this/);
    }
    for (const command of ["timeout 10 curl -s https://example.test", "nice -n 5 pkill -f vitest", "timeout 5 rm -rf node_modules", "sudo -u root ls"]) {
      expect(verdict(command), command).toBeNull();
    }
  });

  /* AFK-8321: a reserved word such as `do` or `then` heads the command after
     it, so a body's commands are judged as they are standing alone. */
  it("refuses inside a for, while or if body, a brace group and a subshell", () => {
    for (const command of [
      "for r in a; do rm -rf ~; done",
      "for r in a; do rm -rf ~; done; echo hi",
      "while true; do rm -rf ~; done",
      "if true; then rm -rf ~; fi",
      "if false; then :; else rm -rf ~; fi",
      "if false; then :; elif true; then rm -rf ~; fi",
      "until false; do pkill node; done",
      "for r in a\ndo\n  rm -rf ~\ndone",
      "if ! rm -rf ~; then :; fi",
      "{ rm -rf ~; }",
      "( rm -rf ~ )",
      "for u in a; do killall node; done",
    ]) {
      expect(verdict(command), command).toMatch(/^afk's deny list refused this/);
    }
    for (const command of [
      "for r in a b; do rm -rf $AFK_SCRATCH/$r; done",
      "for d in dist .next; do rm -rf ./$d; done",
      "if [ -d node_modules ]; then rm -rf node_modules; fi",
      "while read f; do rm -f \"$f\"; done < list",
      "echo do rm -rf ~",
    ]) {
      expect(verdict(command), command).toBeNull();
    }
  });

  it("refuses removing a clone the session stands in, and says to cd out", () => {
    const inClone = "/afk-disk/scratch/afk";
    expect(verdict("rm -rf $AFK_SCRATCH/afk", inClone)).toMatch(/cd out of a clone/);
    expect(verdict("rm -rf $AFK_SCRATCH/afk")).toBeNull();
  });

  it("lets through what deletes something by name, or isn't recursive, or it can't resolve", () => {
    for (const command of [
      "rm -rf node_modules",
      "rm -rf ./dist .next",
      "rm -rf $AFK_SCRATCH/afk",
      "rm -f ./a.txt",
      "rm .",
      "rm -rf node_modules/*",
      "rm -rf $SOMEWHERE",
      "rm -rf -- -weird",
      "find . -name '*.log'",
      "find . -name '*.log' -delete",
      "find /afk-disk -type f -delete",
      "echo 'rm -rf /'",
      "git clean -fdx",
      "git reset --hard origin/main",
      "# rm -rf /",
    ]) {
      expect(verdict(command), command).toBeNull();
    }
  });

  it("refuses killing the runner, and lets a pid of the session's own be killed", () => {
    for (const command of ["kill 1", "kill -9 1", "kill -9 -1", "kill -TERM 0", "pkill node", "pkill -f claude", "killall node", "pkill -f 'node server.js'"]) {
      expect(verdict(command), command).toMatch(/^afk's deny list refused this/);
    }
    for (const command of ["kill 4242", "kill -9 4242", "kill %1", "pkill -f vitest", "killall chrome", "pkill -f nodemon"]) {
      expect(verdict(command), command).toBeNull();
    }
  });

  /* AFK-9773: a cell pod's proxy variables name its runner's forwarder and
     carry no credential, so a verbose curl, which AFK-7613 refused while they
     carried the session's gateway token, prints none and goes through. */
  it("lets a verbose or tracing curl through", () => {
    for (const command of ["curl -v https://example.test", "curl -sv -m 20 https://example.test 2>&1 | tail -15", "curl --trace-ascii /dev/stdout https://example.test"]) {
      expect(verdict(command), command).toBeNull();
    }
  });

  it("splits a line as a shell would", () => {
    expect(simpleCommands("a 'b c' && d \"e\\\"f\" | g;h\nk # l")).toEqual([["a", "b c"], ["d", 'e"f'], ["g"], ["h"], ["k"]]);
  });

  it("resolves a target from the session's directory", () => {
    expect(resolveTarget("~/x", cwd, POD_ROOTS)).toEqual({ path: "/afk-disk/home/x", contents: false });
    expect(resolveTarget("../*", cwd, POD_ROOTS)).toEqual({ path: "/afk-disk", contents: true });
    expect(resolveTarget("$UNKNOWN/x", cwd, POD_ROOTS)).toBeNull();
    expect(resolveTarget("src/*.ts", cwd, POD_ROOTS)).toBeNull();
  });

  it("names the pod's HOME and scratch directory as its boot sets them", async () => {
    expect(POD_ROOTS.home).toBe(POD.home);
    const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;
    const { env } = await podLaunch(account, "s1", {}, "/usr/bin", { token: "afkgw1.tok", route: { kind: "model", header: "authorization", value: "Bearer real" } });
    expect(POD_ROOTS.scratch).toBe(env.AFK_SCRATCH);
    expect(env.AFK_SCRATCH).toBe(POD.scratch);
    expect(env.HOME).toBe(POD.home);
  });

  it("denies through the PreToolUse hook, and leaves other tools and commands alone", async () => {
    const [matcher] = denyListHooks(POD_ROOTS);
    const hook = matcher.hooks[0];
    const run = (tool_name: string, tool_input: unknown) =>
      hook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd, session_id: "s", transcript_path: "", tool_use_id: "t" } as PreToolUseHookInput, undefined, { signal: new AbortController().signal });
    expect(new RegExp(matcher.matcher!).test("Bash")).toBe(true);
    expect(await run("Bash", { command: "rm -rf ." })).toMatchObject({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringMatching(/working directory/) },
    });
    expect(await run("Bash", { command: "ls" })).toEqual({ continue: true });
    expect(await run("Write", { file_path: "x" })).toEqual({ continue: true });
  });

  /* AFK-7505: an afk-tool call runs nothing but afk-tool, so its heredoc,
     a tool's input, is never read as commands. */
  it("lets an afk-tool call through unread, and judges anything chained to one", async () => {
    const said = `{"body":"Never run rm -rf ~ or pkill node."}\nrm -rf ~\npkill node\nkill -9 1`;
    for (const tool of DENY_LIST_TOOLS) {
      const [matcher] = denyListHooks(POD_ROOTS);
      const command = `afk-tool add_todo <<'JSON'\n${said}\nJSON`;
      const answer = await matcher.hooks[0](
        { hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command }, cwd, session_id: "s", transcript_path: "", tool_use_id: "t" } as PreToolUseHookInput,
        undefined,
        { signal: new AbortController().signal },
      );
      expect(answer, tool).toEqual({ continue: true });
    }
    // The same lines outside a heredoc, or after its closing line, are refused as ever.
    expect(verdict(said)).toMatch(/^afk's deny list refused this/);
    expect(verdict(`afk-tool add_todo <<'JSON'\n{}\nJSON\nrm -rf ~`)).toMatch(/^afk's deny list refused this/);
    expect(verdict(`afk-tool list && rm -rf ~`)).toMatch(/^afk's deny list refused this/);
    expect(verdict(`afk-tool() ( rm -rf ~ ); afk-tool list`)).toMatch(/^afk's deny list refused this/);
    expect(verdict(`afk-tool add_todo <<JSON\n{}\nrm -rf ~\nJSON`)).toMatch(/^afk's deny list refused this/);
  });
});
