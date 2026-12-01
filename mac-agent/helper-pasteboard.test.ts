import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The root helper's `pasteboard` (AFK-2688), with every command it runs
 * stubbed. simctl's pbcopy and pbpaste need a host pboard, which only a GUI
 * session has, so the helper runs them as the lease user inside
 * afk-console's session: a fixed argv, an empty environment, the text on
 * stdin and never in argv.
 */

type Call = { file: string; args: string[]; env?: unknown; input: string };
type Answer = { out?: string; err?: string; code?: number; signal?: string };
const calls: Call[] = [];
let answerOf: (file: string, args: string[]) => Answer = () => ({ out: "" });

vi.mock("node:child_process", async (actual) => ({
  ...(await actual<typeof import("node:child_process")>()),
  execFile: (file: string, args: string[], opts: { env?: unknown }, cb: (err: unknown, stdout: string, stderr: string) => void) => {
    const call: Call = { file, args, env: opts?.env, input: "" };
    calls.push(call);
    const a = answerOf(file, args);
    queueMicrotask(() =>
      a.code || a.signal ? cb(Object.assign(new Error(`Command failed: ${file}`), { code: a.code ?? null, signal: a.signal ?? null }), "", a.err ?? "") : cb(null, a.out ?? "", a.err ?? ""),
    );
    return { stdin: { on() {}, end(s?: string) { call.input = s ?? ""; } } };
  },
}));

const state = { dir: mkdtempSync(path.join(tmpdir(), "afk-helper-state-")) };
process.env.AFK_MAC_HELPER_STATE = state.dir;
const helper = await import("./helper.mts");
const { answer, consoleTools, pasteboardArgv, PASTEBOARD_MAX } = helper;

const NAME = "afk-lease-600";
const UDID = "AE3A57C0-5DD6-4706-840B-38B9CD0E0B1C";
const CONSOLE_UID = 405;
const u = helper.leaseUser(NAME, 600);

beforeEach(() => {
  calls.length = 0;
  mkdirSync(state.dir, { recursive: true });
  writeFileSync(path.join(state.dir, "ledger.json"), JSON.stringify({ next: 601, users: { [NAME]: { uid: 600, createdAt: "2026-10-28T00:00:00Z" } } }));
  consoleTools.owner = () => CONSOLE_UID;
  answerOf = (file) => (file === "/usr/bin/dscl" ? { out: `UniqueID: ${CONSOLE_UID}\n` } : { out: "" });
});

afterAll(() => rmSync(state.dir, { recursive: true, force: true }));

const launchctl = () => calls.filter((c) => c.file === "/bin/launchctl");

describe("a lease user's clipboard through the root helper (AFK-2688)", () => {
  it("runs the lease user's own simctl on its own set, inside the console user's GUI session, with nothing of the helper's environment", () => {
    expect(pasteboardArgv(CONSOLE_UID, u, "copy", UDID)).toEqual([
      "asuser", "405",
      "/usr/bin/sudo", "-n", "-u", NAME, "-H",
      "/usr/bin/env", "-i", `HOME=/Users/${NAME}`, `USER=${NAME}`, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=en_US.UTF-8",
      "/usr/bin/xcrun", "simctl", "--set", `/Users/${NAME}/sims`, "pbcopy", UDID,
    ]);
    expect(pasteboardArgv(CONSOLE_UID, u, "paste", UDID).at(-2)).toBe("pbpaste");
  });

  it("copies the text through stdin, never argv, and pastes what simctl printed", async () => {
    const text = "a secret-looking value ✓";
    expect(await answer({ verb: "pasteboard", name: NAME, op: "copy", udid: UDID, text })).toEqual({ copied: true });
    const [copy] = launchctl();
    expect(copy.args).toEqual(pasteboardArgv(CONSOLE_UID, u, "copy", UDID));
    expect(copy.args.join(" ")).not.toContain("secret");
    expect(copy.input).toBe(text);
    expect(copy.env).toEqual({});

    answerOf = (file) => (file === "/usr/bin/dscl" ? { out: `UniqueID: ${CONSOLE_UID}\n` } : { out: "from the device" });
    expect(await answer({ verb: "pasteboard", name: NAME, op: "paste", udid: UDID })).toEqual({ text: "from the device" });
  });

  it("refuses a user it didn't make, a device that isn't a udid, an op it doesn't know and text over the cap, running nothing", async () => {
    const refused = (req: Record<string, unknown>) => answer({ verb: "pasteboard", ...req } as never);
    await expect(refused({ name: "laurence", op: "copy", udid: UDID, text: "x" })).rejects.toThrow(/not a lease user this helper made/);
    await expect(refused({ name: NAME, op: "copy", udid: "booted", text: "x" })).rejects.toThrow(/udid/);
    await expect(refused({ name: NAME, op: "erase", udid: UDID })).rejects.toThrow(/copy or paste/);
    await expect(refused({ name: NAME, op: "copy", udid: UDID, text: "x".repeat(PASTEBOARD_MAX + 1) })).rejects.toThrow(/at most/);
    await expect(refused({ name: NAME, op: "copy", udid: UDID })).rejects.toThrow(/takes text/);
    await expect(refused({ name: NAME, op: "paste", udid: UDID, text: "x" })).rejects.toThrow(/takes no text/);
    expect(launchctl()).toEqual([]);
  });

  it("refuses where the console user isn't at the console, since there is no pboard to reach", async () => {
    consoleTools.owner = () => 0;
    await expect(answer({ verb: "pasteboard", name: NAME, op: "paste", udid: UDID })).rejects.toThrow(/afk-console logged in to the GUI/);
    expect(launchctl()).toEqual([]);
  });

  it("says why simctl failed: its stderr, or how it ended where it said nothing", async () => {
    answerOf = (file) => (file === "/usr/bin/dscl" ? { out: `UniqueID: ${CONSOLE_UID}\n` } : { code: 148, err: "Invalid device: 00000000\n" });
    await expect(answer({ verb: "pasteboard", name: NAME, op: "paste", udid: UDID })).rejects.toThrow(/^simctl pbpaste: Invalid device: 00000000$/);
    // simctl with no pboard in reach, as a lease user's once was: a crash, and nothing on stderr.
    answerOf = (file) => (file === "/usr/bin/dscl" ? { out: `UniqueID: ${CONSOLE_UID}\n` } : { signal: "SIGSEGV" });
    await expect(answer({ verb: "pasteboard", name: NAME, op: "copy", udid: UDID, text: "x" })).rejects.toThrow(/^simctl pbcopy was killed by SIGSEGV, saying nothing on stderr$/);
    answerOf = (file) => (file === "/usr/bin/dscl" ? { out: `UniqueID: ${CONSOLE_UID}\n` } : { code: 139 });
    await expect(answer({ verb: "pasteboard", name: NAME, op: "copy", udid: UDID, text: "x" })).rejects.toThrow(/^simctl pbcopy exited 139, saying nothing on stderr$/);
  });

  it("is a verb the helper says it has", async () => {
    expect(((await answer({ verb: "hello" })) as { verbs: string[] }).verbs).toContain("pasteboard");
  });
});
