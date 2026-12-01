import { describe, expect, it } from "vitest";
import { browserCommand } from "./design-render";
import { httpBackendCommand } from "./git-remote";
import { removeCommand } from "./remove-tree";
import { RUNNER_SCRIPT, runnerCommand } from "./runner-link";
import { WORK_CLAMP, clamped } from "./work-class";

// AFK-3363: the board's job runs Interactive, and what it starts runs clamped
// back below it.

describe("clamped", () => {
  it("runs the command under taskpolicy's utility clamp on macOS, never -b", () => {
    expect(WORK_CLAMP).toBe("utility");
    expect(clamped("/bin/sh", ["-c", "true"], "darwin")).toEqual(["/usr/sbin/taskpolicy", ["-c", "utility", "/bin/sh", "-c", "true"]]);
  });

  it("leaves the command as it is where there is no taskpolicy", () => {
    expect(clamped("/bin/sh", ["-c", "true"], "linux")).toEqual(["/bin/sh", ["-c", "true"]]);
  });
});

describe("spawnRunner", () => {
  it("starts each runner clamped", () => {
    const [command, args] = runnerCommand("darwin");
    expect(command).toBe("/usr/sbin/taskpolicy");
    expect(args.slice(0, 3)).toEqual(["-c", "utility", process.execPath]);
    expect(args.at(-1)).toBe(RUNNER_SCRIPT);
  });
});

describe("every heavy root the server starts", () => {
  const CLAMP = ["/usr/sbin/taskpolicy", "-c", "utility"];
  const head = ([command, args]: [string, string[]]) => [command, ...args.slice(0, 2)];

  it("a headless browser, git http-backend and a tree's rm -rf", () => {
    expect(head(browserCommand("/Applications/Chrome", ["--headless=new"], "darwin"))).toEqual(CLAMP);
    expect(browserCommand("/Applications/Chrome", ["--headless=new"], "darwin")[1].slice(2)).toEqual(["/Applications/Chrome", "--headless=new"]);
    expect(httpBackendCommand("darwin")).toEqual([CLAMP[0], [...CLAMP.slice(1), "git", "http-backend"]]);
    expect(removeCommand("/tmp/x", "darwin")).toEqual([CLAMP[0], [...CLAMP.slice(1), "rm", "-rf", "--", "/tmp/x"]]);
  });


  it("each passes its command through off macOS", () => {
    expect(httpBackendCommand("linux")).toEqual(["git", ["http-backend"]]);
    expect(removeCommand("/tmp/x", "linux")).toEqual(["rm", ["-rf", "--", "/tmp/x"]]);
  });
});
