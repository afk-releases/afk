import { describe, expect, it } from "vitest";
import { GO_AHEAD_PROMPT, batchPaths, goAheadPreamble, goAheadTitle, passedOnNote } from "./go-ahead-check";

/** afk's go-ahead check's words and the paths it is quoted rules for (AFK-10942). */
describe("the go-ahead check's briefing", () => {
  // Criterion 3: AFK-10941's passing prompt, its revision's fourth step and its two calls included.
  it("is AFK-10941's passing prompt, with its todo and clone named, then the rules", () => {
    const told = goAheadPreamble({ ref: "AFK-7", clone: "/work/afk", rules: ["- The rules this change meets"] });
    expect(GO_AHEAD_PROMPT.startsWith("You are afk's go-ahead check for {REF}.")).toBe(true);
    expect(GO_AHEAD_PROMPT).toContain("4. Then try to break the plan before you approve it.");
    expect(GO_AHEAD_PROMPT).toContain('"Build as planned" where the plan is right as asked');
    expect(GO_AHEAD_PROMPT).toContain('or "Build, with these terms"');
    expect(GO_AHEAD_PROMPT).toContain("`pass_on` (todo: {REF}), with your reading");
    // Criterion 4: consent, and a secret, a credential or a delivered environment, are passed on.
    expect(GO_AHEAD_PROMPT).toContain("consent to act (anything it asks leave to run, deliver, spend, sign in, or change on a live place)");
    expect(GO_AHEAD_PROMPT).toContain("any question naming a secret, a credential or a delivered environment (staging, a hub, a cell, production)");
    expect(told).toContain("You are afk's go-ahead check for AFK-7.");
    expect(told).toContain("afk's code at main, in /work/afk,");
    expect(told).not.toContain("{REF}");
    expect(told.endsWith("\n\n- The rules this change meets")).toBe(true);
    expect(goAheadPreamble({ ref: "AFK-7", clone: "/c", rules: [] }).endsWith("don't look for others.")).toBe(true);
    expect(goAheadTitle("AFK-7")).toBe("Go-ahead check for AFK-7");
  });

  it("tells the next holder what the check read, or that it stopped", () => {
    expect(passedOnNote({ reading: "The store's shape is the filer's call." })).toMatch(/passed it on to you unanswered.*Its reading: The store's shape is the filer's call\.$/);
    expect(passedOnNote({ stalled: true })).toContain("stopped without answering it");
  });
});

describe("the paths a batch is about", () => {
  const files = ["src/lib/route-policy.ts", "src/lib/session-asking.ts", "docs/route-policy.ts"];
  it("takes each subject's paths and every path its words name, a bare file name as every file it ends", () => {
    const paths = batchPaths(
      [
        { question: "Change route-policy.ts and src/components/QuestionCard.tsx?", options: [{ label: "Yes", description: "and afk:src/lib/grill.ts" }], subject: { paths: ["src/lib/x.ts"] } },
        { question: "Then ./src/lib/session-asking.ts", header: "Asking", options: [{ label: "Fine" }] },
      ],
      files,
    );
    expect(paths).toEqual(["src/lib/x.ts", "src/lib/route-policy.ts", "docs/route-policy.ts", "src/components/QuestionCard.tsx", "src/lib/grill.ts", "src/lib/session-asking.ts"]);
    expect(batchPaths([{ question: "No path here.", options: [{ label: "Ok" }] }], files)).toEqual([]);
  });
});
