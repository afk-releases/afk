import { describe, expect, it } from "vitest";
import type { CheckRun } from "../domain/chrome-status";
import { evidenceGates } from "../releases-gates";
import { lineWords, unmetEvidence } from "./chain";
import { checkJudged } from "./release-check";
import { checkShort, checkToolWords } from "./release-check-lines";

/*
 * The release gate's words (AFK-11878), as AFK-11815's plan words them: row
 * 5 on the evidence line (the Move sheet, Install now), row 4 on Releases'
 * grid line, and the tool words for list_deliveries and deliver's refusal.
 */

const A = "a".repeat(40);
const B = "b".repeat(40);
const G = { repo: "afk", check: "suite" };

const run = (sha: string, state: CheckRun["state"], o: Partial<CheckRun> = {}): CheckRun => ({
  id: `${state}-${sha.slice(0, 4)}-${Math.random().toString(36).slice(2, 10)}`,
  productId: "p",
  repoName: "afk",
  landingId: null,
  name: "suite",
  trigger: "release",
  sha,
  state,
  output: null,
  startedAt: "2026-11-29T18:40:00.000Z",
  endedAt: state === "running" ? null : "2026-11-29T18:47:00.000Z",
  ...o,
});

describe("the check gate's line in each state", () => {
  const line = (runs: CheckRun[]) => checkJudged(G, [A], runs).item;

  it("words passed, running, waiting for room and failed as rows 5, 4 and the tool words", () => {
    const passed = line([run(A, "passed")]);
    expect(passed).toMatchObject({ met: true, label: "Whole suite passed at afk aaaaaaa, 2026-11-29 18:47 UTC" });
    expect(checkShort(passed.label)).toBe("whole suite: passed");
    expect(checkToolWords(passed.label)).toBe("whole suite: passed at afk aaaaaaa");

    const running = line([run(A, "running")]);
    expect(running).toMatchObject({ met: false, label: "Whole suite is running at afk aaaaaaa, since 2026-11-29 18:40 UTC" });
    expect(checkShort(running.label)).toBe("whole suite: running");
    expect(checkToolWords(running.label)).toBe("whole suite: running at afk aaaaaaa");

    const room = line([run(A, "running", { waitsFor: "room" })]);
    expect(room.label).toBe("Whole suite waits for room to run at afk aaaaaaa");
    expect(checkShort(room.label)).toBe("whole suite: waiting for room");
    expect(checkToolWords(room.label)).toBe("whole suite: waiting for room at afk aaaaaaa");

    const red = line([run(A, "failed", { failedFiles: ["a", "b", "c"], incident: "AFK-9" })]);
    expect(red).toMatchObject({ met: false, overridable: true, label: "Whole suite failed at afk aaaaaaa in 3 test files (AFK-9)" });
    expect(checkShort(red.label)).toBe("whole suite: failed in 3 test files");
    expect(checkToolWords(red.label)).toBe("whole suite: failed at afk aaaaaaa in 3 test files (AFK-9)");

    // Skipped as a check it needs failed: red, its need named.
    const skipped = line([run(A, "skipped", { incident: "AFK-9", failedFiles: [] })]);
    expect(skipped).toMatchObject({ met: false, label: "Whole suite was skipped at afk aaaaaaa: a check it needs failed (AFK-9)" });
    expect([checkShort(skipped.label), checkToolWords(skipped.label)]).toEqual(["whole suite: a check it needs failed", "whole suite: skipped at afk aaaaaaa: a check it needs failed (AFK-9)"]);
    // A skip whose why isn't read yet is under way, never red.
    expect(line([run(A, "skipped", { startedAt: "2026-11-29T18:40:00.000Z" })]).label).toBe("Whole suite is running at afk aaaaaaa, since 2026-11-29 18:40 UTC");
    // A red run whose incident is still being filed names none yet.
    expect(line([run(A, "failed", { incident: "pending" })]).label).toBe("Whole suite failed at afk aaaaaaa");

    // A check that declares no report gives no count.
    const bare = line([run(A, "failed", { incident: "AFK-9" })]);
    expect(bare.label).toBe("Whole suite failed at afk aaaaaaa (AFK-9)");
    expect(checkShort(bare.label)).toBe("whole suite: failed");
  });

  it("reads every commit a version runs, its label the worst and each commit's line beneath", () => {
    const j = checkJudged(G, [A, B], [run(A, "passed"), run(B, "running")]);
    expect(j.item).toMatchObject({ met: false, label: "Whole suite is running at afk bbbbbbb, since 2026-11-29 18:40 UTC" });
    expect(j.item.detail).toEqual(["Whole suite passed at afk aaaaaaa, 2026-11-29 18:47 UTC", "Whole suite is running at afk bbbbbbb, since 2026-11-29 18:40 UTC"]);
    expect(j.ask).toEqual([]);
    expect(checkJudged(G, [A, B], [run(A, "passed")]).ask).toEqual([B]);
    expect(checkJudged(G, [A, B], [run(A, "passed"), run(B, "passed")]).item.met).toBe(true);
    expect(checkJudged(G, "afk.commit at 1234567 names no commit of afk", []).item).toMatchObject({ met: false, label: "Whole suite can't be judged: afk.commit at 1234567 names no commit of afk" });
  });
});

describe("the check gate on Releases and in the tools", () => {
  const item = (label: string, met = false) => ({ key: "check:afk/suite", label, met, overridable: true });

  it("marks running and waiting for room under way, a red run not yet with Override, a pass met", () => {
    const [running, room, red, passed] = evidenceGates([
      item("Whole suite is running at afk aaaaaaa, since 2026-11-29 18:40 UTC"),
      item("Whole suite waits for room to run at afk aaaaaaa"),
      item("Whole suite failed at afk aaaaaaa in 3 test files (AFK-9)"),
      item("Whole suite passed at afk aaaaaaa, 2026-11-29 18:47 UTC", true),
    ]);
    expect(running).toMatchObject({ label: "whole suite: running", detail: "Whole suite is running at afk aaaaaaa, since 2026-11-29 18:40 UTC", mark: "under-way" });
    expect(room).toMatchObject({ label: "whole suite: waiting for room", mark: "under-way" });
    expect(red).toMatchObject({ label: "whole suite: failed in 3 test files", mark: "not-yet", overridable: true });
    expect(passed).toMatchObject({ label: "whole suite: passed", detail: "Whole suite passed at afk aaaaaaa, 2026-11-29 18:47 UTC", mark: "met" });
    const [overridden] = evidenceGates([{ ...item("Whole suite failed at afk aaaaaaa (AFK-9)", true), override: { by: "Laurence", reason: "a flaky test", at: "2026-11-29T19:00:00.000Z" } }]);
    expect(overridden).toMatchObject({ label: "whole suite: failed (overridden by Laurence)", detail: "Whole suite failed at afk aaaaaaa (AFK-9) (overridden by Laurence: a flaky test)", mark: "met" });
  });

  it("says a check's line in its tool words in deliver's refusal, and any other line as its label", () => {
    expect(unmetEvidence("hub", [item("Whole suite failed at afk aaaaaaa in 3 test files (AFK-9)"), { key: "soak", label: "soaked 1h of the policy's 2h: 1h to go", met: false, overridable: true }])).toBe(
      "hub's chain step isn't met: ✗ whole suite: failed at afk aaaaaaa in 3 test files (AFK-9); soaked 1h of the policy's 2h: 1h to go. A Production approver may override a gate on its line on Releases, with a reason.",
    );
    expect(lineWords(item("Whole suite hasn't run at afk aaaaaaa yet: evaluating the step starts it"))).toBe("Whole suite hasn't run at afk aaaaaaa yet: evaluating the step starts it");
  });
});
