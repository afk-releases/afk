import { describe, expect, it } from "vitest";
import { cappedSubject, longSubjectsNote, longSubjectsRefusal, SUBJECT_MAX, subjectLength } from "./commit-subject";

describe("the subject cap (AFK-2218)", () => {
  it("counts characters rather than bytes or UTF-16 units", () => {
    expect(SUBJECT_MAX).toBe(72);
    expect(subjectLength("a — b · c")).toBe(9);
    // An astral character is two UTF-16 units and one character.
    expect("𝄞".length).toBe(2);
    expect(subjectLength("𝄞")).toBe(1);
  });

  it("names each commit and says how to reword it, without an interactive rebase", () => {
    const long = [
      { sha: "abc1234", subject: "x".repeat(73), length: 73 },
      { sha: "def5678", subject: "y".repeat(90), length: 90 },
    ];
    expect(longSubjectsNote([])).toBeNull();
    expect(longSubjectsNote(long)).toMatch(/^These commits' subjects run past 72 characters, and the confirming call refuses them: abc1234 \(73 characters\).*def5678 \(90 characters\)/);
    const refusal = longSubjectsRefusal(long, "landed");
    expect(refusal).toMatch(/^2 commits on this branch carry subjects over 72 characters/);
    expect(refusal).toContain("Nothing landed, and main didn't move.");
    expect(refusal).toContain("`git commit --amend`");
    expect(refusal).toContain("`git rebase --exec`");
    expect(refusal).toContain("Interactive rebase isn't open to a session.");
    expect(refusal).toMatch(/--force`, and call land again without what, paths and diff for a fresh preview\.$/);
    expect(longSubjectsRefusal(long.slice(0, 1), "verify")).toMatch(/^A commit on this branch carries a subject .* No Verify was asked for\. .*and ask for your Verify again\.$/);
  });

  it("holds a subject the lander writes to the cap", () => {
    expect(cappedSubject("Regenerate what copies handed back", "short")).toBe("Regenerate what copies handed back");
    expect(cappedSubject(`Regenerate what ${"a".repeat(30)} and ${"b".repeat(30)} handed back`, "Regenerate what the checks handed back")).toBe("Regenerate what the checks handed back");
    expect(() => cappedSubject("x".repeat(73), "y".repeat(73))).toThrow(/runs past 72 characters/);
  });
});
