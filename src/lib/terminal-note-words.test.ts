import { describe, expect, it } from "vitest";
import { keptClause, noteWith, refusedClause, splitNote } from "./terminal-note-words";

describe("a terminal tab's note (AFK-8835)", () => {
  it("leads by whether the repo had a checkout, never by the reason", () => {
    const note = noteWith("afk", [
      { repo: "afk-deploy", had: false, why: "there's no main on afk's remote yet" },
      { repo: "afk", had: true, why: keptClause("local commits") },
    ]);
    expect(note).toBe("afk\nafk-deploy isn't in this terminal: there's no main on afk's remote yet. afk wasn't brought up to main: it has local commits.");
    expect(splitNote(note)).toEqual({
      tab: "afk",
      left: "afk-deploy isn't in this terminal: there's no main on afk's remote yet. afk wasn't brought up to main: it has local commits.",
    });
  });

  it("keeps a note with nothing left alone as the tab's own words", () => {
    expect(noteWith("FIX-3", [])).toBe("FIX-3");
    expect(noteWith(null, [])).toBeNull();
    expect(splitNote(noteWith(null, [{ repo: "app", had: false, why: "x" }]))).toEqual({ tab: null, left: "app isn't in this terminal: x." });
  });

  it("words an agent's fragments of any age as whole clauses", () => {
    expect(keptClause("local changes")).toBe("it has local changes");
    expect(keptClause("on HEAD")).toBe("it's on no branch");
    expect(keptClause("on feature-x")).toBe("it's on the branch feature-x");
    expect(refusedClause("your terminal had no room left for its main's bundle")).toBe("your terminal ran out of room for main's bundle");
    expect(refusedClause("the bundle didn't arrive whole")).toBe("the bundle didn't arrive whole");
  });
});
