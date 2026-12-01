import { describe, expect, it } from "vitest";
import { castEvents, castTextBySteps, plainText, PROMPT, readTerminal, retime, terminalStepTimes, type TerminalChunk } from "./terminal-cast";

const cmd = (text: string, f = "0;;10;10") => `\x1b]697;afk-cmd;${f}\x07${text}\r\n`;

describe("readTerminal (AFK-1865)", () => {
  it("reads traced commands and their output, each at its chunk's time", () => {
    const run = readTerminal([
      { at: 1000, data: `\x1b]697;afk-clock;1700000000500\x07${cmd("echo hi")}hi\r\n` },
      { at: 3000, data: `${cmd("ls")}a\r\n` },
    ]);
    expect(run.clockOffsetMs).toBe(1000 - 1700000000500);
    expect(run.events).toEqual([
      { kind: "command", at: 1000, text: "echo hi", step: true },
      { kind: "output", at: 1000, data: "hi\r\n" },
      { kind: "command", at: 3000, text: "ls", step: true },
      { kind: "output", at: 3000, data: "a\r\n" },
    ]);
  });

  it("keeps only depth-one commands as steps: not a function's, a subshell's, a loop's own line, a sourcing or an assignment alone", () => {
    const run = readTerminal([
      {
        at: 0,
        data: [cmd("f"), cmd("cd /tmp", "0;f;10;10"), cmd("x=1"), cmd("for i in 1 2"), `\x1b${cmd("echo cs", "1;;10;11")}`, cmd("echo sub", "1;;10;12"), cmd(". e2e/install.sh"), `\x1b${cmd("curl -s x")}`, `\x1b${cmd("cd /tmp", "0;g;10;10")}`].join(""),
      },
    ]);
    const steps = run.events.filter((e) => e.kind === "command" && e.step).map((e) => (e.kind === "command" ? e.text : ""));
    expect(steps).toEqual(["f", "curl -s x"]);
  });

  it("joins a pipeline's stages into one step, in the order they were forked", () => {
    const run = readTerminal([{ at: 0, data: cmd("head -2", "0;;10;31") + cmd("ls /", "0;;10;30") + cmd("wc -l", "0;;10;32") + "2\r\n" }]);
    const steps = run.events.filter((e) => e.kind === "command" && e.step);
    expect(steps).toHaveLength(1);
    expect(steps[0].kind === "command" && steps[0].text).toBe("ls / | head -2 | wc -l");
  });

  it("takes every command under plain sh, which says nothing of depth", () => {
    const run = readTerminal([{ at: 0, data: `\x1b]697;afk-cmd\x07echo a\r\na\r\n` }]);
    expect(run.events[0]).toEqual({ kind: "command", at: 0, text: "echo a", step: true });
  });

  it("notes where each of the proxy's exchanges started, by its number", () => {
    const run = readTerminal([{ at: 5, data: `${cmd("curl x")}\x1b]697;afk-http;1\x07${cmd("echo done")}done\r\n` }]);
    expect(run.exchanges.get(1)).toBe(1);
    expect(run.events[1]).toEqual({ kind: "output", at: 5, data: "" });
  });
});

describe("retime (AFK-1865)", () => {
  const chunks: TerminalChunk[] = [
    { at: 0, data: cmd("npm i") },
    { at: 100, data: "added 1\r\n" },
    { at: 60_100, data: "done\r\n" },
    { at: 60_200, data: cmd("ls") },
    { at: 60_300, data: "a\r\n" },
  ];

  it("times each step as the run took it, not as the cast re-times it, the last to the run's last output (AFK-4638)", () => {
    expect(terminalStepTimes(readTerminal(chunks))).toEqual([
      { title: "npm i", ms: 60_200 },
      { title: "ls", ms: 100 },
    ]);
    expect(terminalStepTimes(readTerminal([]))).toEqual([]);
  });

  it("types each step's command after a prompt, cuts a long silence and holds output before the next", () => {
    const cast = retime(readTerminal(chunks), { title: "Install" });
    const lines = cast.cast.trim().split("\n");
    expect(JSON.parse(lines[0])).toEqual({ version: 2, width: 100, height: 30, title: "Install" });
    expect(cast.steps.map((s) => s.title)).toEqual(["npm i", "ls"]);
    expect(cast.steps[0].offsetMs).toBe(500);
    // A minute's install reads in seconds.
    expect(cast.durationMs).toBeLessThan(15_000);
    const events = castEvents(cast.cast);
    expect(events.slice(0, 2).map((e) => e.data)).toEqual([PROMPT, "n"]);
    expect(events.map((e) => e.data).join("")).toContain("added 1\r\ndone\r\n");
    // The output is held at least the minimum before the next prompt.
    const done = events.find((e) => e.data.includes("done"))!;
    expect(cast.steps[1].offsetMs - done.at).toBeGreaterThanOrEqual(800);
  });

  it("takes the runner's named steps where it gave them, each where it falls in the cast", () => {
    const cast = retime(readTerminal(chunks), { named: [{ title: "Install", at: 0 }, { title: "List", at: 60_250 }] });
    expect(cast.steps.map((s) => s.title)).toEqual(["Install", "List"]);
    expect(cast.steps[1].offsetMs).toBeGreaterThan(cast.steps[0].offsetMs);
  });

  it("reads back as text, step by step", () => {
    const cast = retime(readTerminal(chunks));
    expect(castTextBySteps(cast.cast, cast.steps)).toEqual(["$ npm i\nadded 1\ndone", "$ ls\na"]);
  });
});

describe("plainText", () => {
  it("drops escapes and keeps a line redrawn in place as its last state", () => {
    expect(plainText("\x1b[32mok\x1b[0m\r\n10%\r50%\r100%\r\nab\bc\n")).toBe("ok\n100%\nac");
  });
});
