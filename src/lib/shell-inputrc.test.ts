// AFK-6417. The shell image's readline settings (images/shell/inputrc) keep
// a placed command from showing twice on its line after Enter: bash, given a
// command wider than its pty as a bracketed paste, writes it once and walks
// no cursor back over it at Enter. Run against the bash on this machine,
// which in the checks' image is Debian trixie's, the shell image's own.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const INPUTRC = path.resolve(__dirname, "../../images/shell/inputrc");
const COLS = 40;
const COMMAND = `echo ${"x".repeat(60)}`;
const PROMPT_ON = "\u001b[?2004h";
const home = mkdtempSync(path.join(tmpdir(), "afk-inputrc-"));

afterAll(() => rmSync(home, { recursive: true, force: true }));

/** Bash under `inputrc`, sent `COMMAND` as a placement sends it, then Enter: what it wrote for each. */
async function enterOnPlaced(inputrc: string, env: Record<string, string> = {}): Promise<{ prompt: string; paste: string; enter: string; pid: number }> {
  const pty = await import("node-pty");
  const child = pty.spawn("bash", ["--noprofile", "--norc", "-i"], {
    name: "xterm-256color",
    cols: COLS,
    rows: 24,
    cwd: home,
    encoding: null,
    env: { TERM: "xterm-256color", INPUTRC: inputrc, HOME: home, PS1: "$ ", PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
  });
  // Made before anything can fail: node-pty tells only the listeners it
  // already has, and fires once its waitpid has reaped bash (AFK-10499).
  const exited = new Promise<void>((resolve) => child.onExit(() => resolve()));
  let out = "";
  const seen = (needle: string, from: number) =>
    new Promise<void>((resolve, reject) => {
      const cap = setTimeout(() => reject(new Error(`bash never wrote ${JSON.stringify(needle)}: ${JSON.stringify(out)}`)), 5_000);
      const check = () => {
        if (out.indexOf(needle, from) < 0) return;
        clearTimeout(cap);
        resolve();
      };
      child.onData(check);
      check();
    });
  child.onData((d) => (out += Buffer.from(d as unknown as Buffer).toString("utf8")));
  try {
    await seen(PROMPT_ON, 0);
    const prompt = out;
    child.write(`\u001b[200~${COMMAND}\u001b[201~`);
    await seen(COMMAND.slice(-10), prompt.length);
    await new Promise((r) => setTimeout(r, 200));
    const pasted = out.length;
    child.write("\r");
    await seen(PROMPT_ON, pasted);
    return { prompt, paste: out.slice(prompt.length, pasted), enter: out.slice(pasted), pid: child.pid };
  } finally {
    // SIGHUP makes bash save its history into `home`, so it must be gone
    // before afterAll removes `home` (AFK-10499). Bash now and then takes
    // the SIGHUP and stays at its prompt, so after 2 s, well inside a
    // case's 15 s and four times the slow exit the exit case gives it,
    // SIGKILL ends it without a save.
    child.kill();
    let timer: NodeJS.Timeout | undefined;
    const spared = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), 2_000))),
    ]);
    clearTimeout(timer);
    if (spared) {
      child.kill("SIGKILL");
      await exited;
    }
  }
}

/** Text as it reaches the screen, with the line wraps bash drew taken out. */
const plain = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\r\n]/g, "");

describe("the shell image's readline settings (AFK-6417)", () => {
  it("leave bracketed paste on, so a placement still sees the prompt announce itself (1)", async () => {
    const { prompt } = await enterOnPlaced(INPUTRC);
    expect(prompt).toContain(PROMPT_ON);
  });

  it("write a placed command wider than the pty once, with no cursor move back over it at Enter (2)", async () => {
    const { paste, enter } = await enterOnPlaced(INPUTRC);
    // No highlight drawn, so nothing to take off at Enter.
    expect(paste).not.toContain("\u001b[7m");
    expect(plain(paste).split("echo ").length - 1).toBe(1);
    // Enter's echo: a line end, never a move up, right or back.
    expect(enter).not.toMatch(/\u001b\[\d*[ACD]|\u0008/);
    expect(enter.split(COMMAND.slice(0, 20)).length - 1).toBe(0);
    expect(plain(enter.slice(0, enter.indexOf("\u001b[?2004l")))).toBe("");
  });

  it("leave no shell running once a placement is read, to write into the home afterAll removes (AFK-10499)", async () => {
    // A slow exit, so a helper that returns without waiting for it is
    // caught every time rather than only when bash is slower than a tick.
    const { pid } = await enterOnPlaced(INPUTRC, { PROMPT_COMMAND: "trap 'sleep 0.5' EXIT" });
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });

  it("are what makes the difference: bash's defaults highlight the paste and rewrite it at Enter", async () => {
    const defaults = path.join(home, "defaults");
    writeFileSync(defaults, "set enable-bracketed-paste on\n");
    const { paste, enter } = await enterOnPlaced(defaults);
    expect(paste).toContain("\u001b[7m");
    expect(enter).toMatch(/\u001b\[A/);
    expect(enter).toContain(COMMAND);
  });

  it("need their order: the highlight off first, then paste on, turns the highlight back on", async () => {
    const reversed = path.join(home, "reversed");
    writeFileSync(reversed, "set enable-active-region off\nset enable-bracketed-paste on\n");
    const { paste } = await enterOnPlaced(reversed);
    expect(paste).toContain("\u001b[7m");
  });
});
