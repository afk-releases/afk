import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestCase, TestResult } from "@playwright/test/reporter";
import { describe, expect, it } from "vitest";
import ServerLines, { PRINT_MAX, runnerLogs, type RunnerLog } from "../../e2e/server-lines";

/**
 * e2e/server-lines.ts (AFK-14330): the server's lines while each failed test
 * ran, printed again past the list's summary, so the 16,000 characters the
 * hub keeps of the `e2e` check say why a session didn't start.
 */

function aTest(title: string, line = 10): TestCase {
  return { title, location: { file: "/work/e2e/some.spec.ts", line, column: 5 } } as unknown as TestCase;
}

/** A result as Playwright hands it: at a test's begin its status reads passed until the attempt ends. */
function aResult(retry: number, status: TestResult["status"] = "passed"): TestResult {
  return { retry, status } as unknown as TestResult;
}

/** A reporter on a clock the test moves, printing into `out`. */
function reporter(runners: RunnerLog[] = []) {
  let t = 1_000;
  const out: string[] = [];
  const r = new ServerLines({ write: (text) => out.push(text), runners: () => runners, now: () => t });
  return { r, out, tick: (ms: number) => (t += ms), at: () => t };
}

describe("server-lines", () => {
  it("prints a failed attempt's warnings, errors and session lines, with its runner's log, and nothing of a passed one", async () => {
    const { r, out, tick, at } = reporter([
      { name: "f00d.log", bornAt: 1_500, text: "(node:1) warning\nscripted-cli: no script keyed for this prompt\n" },
      { name: "beef.log", bornAt: 3_500, text: "the passed test's runner\n" },
      // A runner that died as the 16 Dec run's did, under a long stack (AFK-14330).
      {
        name: "dead.log",
        bornAt: 1_600,
        text: `file:///work/.next/standalone/runner/runner.mts:119\n  if (!found) throw new Error(\`no Agent SDK\`);\n\nError: no Agent SDK beside this runner (looked in /work/.next/standalone/node_modules/@anthropic-ai/claude-agent-sdk)\n${"    at frame (node:internal/modules/esm/module_job:561:25)\n".repeat(12)}\nNode.js v24.22.1\n`,
      },
    ]);
    r.onStdOut("[WebServer] e2e: built in 90s\n");
    r.onStdErr("[WebServer] a build warning\n");
    r.onStdOut("[WebServer] e2e: serving on http://127.0.0.1:2899\n");
    r.onStdErr("[WebServer] [afk] boot: the gateway key was made\n");
    r.onStdErr("[WebServer] (node:4799) Warning: NO_COLOR is ignored\n[WebServer] (Use `node --trace-warnings ...` to show where)\n");
    r.onStdErr("[WebServer] (node:5151) Warning: NO_COLOR is ignored\n[WebServer] (Use `node --trace-warnings ...` to show where)\n");

    const failing = aTest("A Do's row shows", 11);
    r.onTestBegin(failing, aResult(0));
    tick(100);
    r.onStdOut("[WebServer] [afk] status-parts: status parts computed in 12 ms\n");
    // Split across chunks, as a pipe may hand it.
    r.onStdErr("[WebServer] [afk] session-manager: session 6d25 didn't start: its runner did not ");
    r.onStdErr("say hello within 60s\n[WebServer] \n[WebServer] Error: boom\n[WebServer]     at one (a.js:1)\n[WebServer]     at two (b.js:2)\n[WebServer]     at three (c.js:3)\n");
    // A second error thrown from the same place keeps its own frame.
    r.onStdErr("[WebServer] Error: bang\n[WebServer]     at one (a.js:1)\n");
    r.onStdOut("[WebServer] [afk] session-manager: session 6d25 compacts before it rests\n");
    r.onStdOut("the test's own line\n", failing);
    r.onStdErr("the test's own error\n", failing);
    tick(1_000);
    r.onTestEnd(failing, aResult(0, "failed"));
    expect(at()).toBe(2_100);

    const passing = aTest("A page loads", 20);
    tick(1_000);
    r.onTestBegin(passing, aResult(0));
    r.onStdErr("[WebServer] [afk] session-manager: a passed test's error\n");
    tick(1_000);
    r.onTestEnd(passing, aResult(0, "passed"));
    r.onEnd({ status: "failed" } as never);
    await r.onExit();

    const text = out.join("");
    // A warning every child process gives prints once, with its count, and without Node's hint.
    expect(text).toContain(
      "e2e: the server's warnings and errors (!) from its start to the first test\n    ! [afk] boot: the gateway key was made\n    ! (node) Warning: NO_COLOR is ignored (×2)\ne2e: the server while",
    );
    expect(text).not.toContain("a build warning");
    expect(text).toContain("e2e: the server while some.spec.ts:11 › A Do's row shows failed, its warnings and errors marked !\n  attempt 1:\n");
    expect(text).toContain("    ! [afk] session-manager: session 6d25 didn't start: its runner did not say hello within 60s\n    ! Error: boom\n    !     at one (a.js:1)\n    !     at two (b.js:2)\n");
    expect(text).not.toContain("at three");
    expect(text).toContain("    ! Error: bang\n    !     at one (a.js:1)\n");
    expect(text).not.toMatch(/^    ! *$/m);
    expect(text).toContain("runner f00d.log, its last lines: (node:1) warning ⏎ scripted-cli: no script keyed for this prompt\n");
    // Its frames left out, the dead runner's error prints whole, inside LINE_MAX.
    expect(text).toContain("Error: no Agent SDK beside this runner (looked in /work/.next/standalone/node_modules/@anthropic-ai/claude-agent-sdk)\n");
    expect(text).not.toContain("at frame");
    expect(text).toContain("      [afk] session-manager: session 6d25 compacts before it rests\n");
    expect(text).not.toContain("status-parts");
    expect(text).not.toContain("the test's own line");
    expect(text).not.toContain("the test's own error");
    expect(text).not.toContain("A page loads");
    expect(text).not.toContain("a passed test's error");
    expect(text).not.toContain("beef.log");
  });

  it("prints nothing where every test passed, a flaky one included", async () => {
    const { r, out } = reporter();
    r.onStdOut("[WebServer] e2e: serving on http://127.0.0.1:2899\n");
    const flaky = aTest("Flaky");
    r.onTestBegin(flaky, aResult(0));
    r.onStdErr("[WebServer] [afk] session-manager: first try's error\n");
    r.onTestEnd(flaky, aResult(0, "failed"));
    r.onTestBegin(flaky, aResult(1));
    r.onTestEnd(flaky, aResult(1, "passed"));
    r.onEnd({ status: "passed" } as never);
    await r.onExit();
    expect(out).toEqual([]);
  });

  it("says where a failed attempt's server wrote nothing and no runner began", () => {
    const { r } = reporter();
    r.onStdOut("[WebServer] e2e: serving on http://127.0.0.1:2899\n");
    const t = aTest("Quiet");
    r.onTestBegin(t, aResult(0));
    r.onTestEnd(t, aResult(0, "timedOut"));
    r.onEnd({ status: "failed" } as never);
    expect(r.render()).toBe(
      "e2e: the server while some.spec.ts:10 › Quiet failed, its warnings and errors marked !\n  attempt 1:\n      (the server wrote no warning or error)\n      (no scripted runner's log began)\n",
    );
  });

  it("keeps within PRINT_MAX however much the server wrote, saying how many lines it left out", () => {
    const { r, tick } = reporter();
    r.onStdOut("[WebServer] e2e: serving on http://127.0.0.1:2899\n");
    for (let i = 0; i < 400; i++) r.onStdErr(`[WebServer] [afk] boot: warning ${i} ${"x".repeat(200)}\n`);
    for (let n = 0; n < 6; n++) {
      const t = aTest(`Failing ${n}`, n);
      for (const retry of [0, 1]) {
        r.onTestBegin(t, aResult(retry));
        for (let i = 0; i < 2_000; i++) r.onStdErr(`[WebServer] [afk] session-manager: session ${n} error ${i} ${"y".repeat(600)}\n`);
        tick(10);
        r.onTestEnd(t, aResult(retry, "failed"));
      }
    }
    r.onEnd({ status: "failed" } as never);
    const text = r.render();
    expect(text.length).toBeLessThanOrEqual(PRINT_MAX);
    for (let n = 0; n < 6; n++) expect(text).toContain(`Failing ${n} failed`);
    expect(text).toMatch(/… \d+ more lines not shown/);
    // A line is cut, so one line can't take a test's share.
    expect(text).not.toContain("y".repeat(400));
  });
});

describe("server-lines' bounds and boot", () => {
  it("counts every line it held and left out, those dropped past HELD_MAX among them", () => {
    const { r } = reporter();
    r.onStdOut("[WebServer] e2e: serving on http://127.0.0.1:2899\n");
    const t = aTest("Noisy");
    r.onTestBegin(t, aResult(0));
    for (let i = 0; i < 2_000; i++) r.onStdErr(`[WebServer] [afk] session-manager: error ${i} ${"z".repeat(600)}\n`);
    r.onTestEnd(t, aResult(0, "failed"));
    r.onEnd({ status: "failed" } as never);
    const text = r.render();
    const shown = text.split("\n").filter((l) => l.startsWith("    ! ")).length;
    const more = Number(/… (\d+) more lines not shown/.exec(text)?.[1]);
    expect(shown).toBeGreaterThan(0);
    expect(shown + more).toBe(2_000);
  });

  it("keeps a long runner log's last line inside LINE_MAX, where the runner says why it ended", () => {
    const log = `${"a line the runner wrote early\n".repeat(40)}the last line says why\n`;
    const { r } = reporter([{ name: "0d6b1c2e-5f3a-4b7c-9d8e-1a2b3c4d5e6f.log", bornAt: 1_000, text: log }]);
    r.onStdOut("[WebServer] e2e: serving on http://127.0.0.1:2899\n");
    const t = aTest("Long runner log");
    r.onTestBegin(t, aResult(0));
    r.onTestEnd(t, aResult(0, "failed"));
    r.onEnd({ status: "failed" } as never);
    expect(r.render()).toContain("the last line says why\n");
  });

  it("holds nothing as the boot's where serve.sh never said it serves, as against E2E_BASE_URL", () => {
    const { r } = reporter();
    r.onStdErr("[WebServer] a warning from no server of ours\n");
    const t = aTest("Against a copy");
    r.onTestBegin(t, aResult(0));
    r.onTestEnd(t, aResult(0, "failed"));
    r.onEnd({ status: "failed" } as never);
    expect(r.render()).not.toContain("from its start to the first test");
  });
});

describe("runnerLogs", () => {
  it("reads each runner's log under $E2E_HOME/home/runners, and none where there is no such directory", () => {
    const home = mkdtempSync(path.join(tmpdir(), "afk-server-lines-"));
    expect(runnerLogs(home)).toEqual([]);
    expect(runnerLogs(undefined)).toEqual([]);
    mkdirSync(path.join(home, "home", "runners"), { recursive: true });
    writeFileSync(path.join(home, "home", "runners", "abc.log"), "its runner exited\n");
    writeFileSync(path.join(home, "home", "runners", "abc.json"), "{}");
    const logs = runnerLogs(home);
    expect(logs.map((l) => [l.name, l.text])).toEqual([["abc.log", "its runner exited\n"]]);
    expect(logs[0].bornAt).toBeGreaterThan(0);
  });
});
