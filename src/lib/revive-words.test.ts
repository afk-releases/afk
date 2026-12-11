import { describe, expect, it } from "vitest";
import { freshDoTitle, reviveTitle, START_FRESH_TITLE, unresumedLine } from "./revive-words";

/* AFK-11146: the Revive press's words, as the todo's body tables them. */
describe("reviveTitle", () => {
  const todo = { ref: "AFK-9", waitOn: null, restAt: null };
  const both = "Start a fresh Do in ⋯ begins a new one.";

  it("says what ended the Do it revives", () => {
    expect(reviveTitle({ ...todo, waitOn: { kind: "needs" } }, { why: "wait" })).toMatch(/^The Do is parked waiting on .+\. Revive resumes that conversation now; Start a fresh Do in ⋯ begins a new one\.$/);
    const now = new Date(2026, 10, 29, 8, 0).getTime();
    expect(reviveTitle({ ...todo, restAt: new Date(2026, 10, 29, 14, 30).toISOString() }, { why: "rest" }, null, now)).toBe(
      `The Do is resting until 14:30. Revive resumes that conversation now; ${both}`,
    );
    expect(reviveTitle(todo, { why: "parked", parked: "stalled" })).toBe(`afk parked the Do after ten minutes stalled. Revive resumes that conversation; ${both}`);
    expect(reviveTitle(todo, { why: "ended", by: "Ada" })).toBe(`Ada ended the Do. Revive resumes that conversation; ${both}`);
    expect(reviveTitle(todo, { why: "restart" })).toBe(`afk restarted and didn't bring the Do back. Revive resumes that conversation; ${both}`);
    expect(reviveTitle(todo, { why: "other" })).toBe(`The Do ended without closing AFK-9. Revive resumes that conversation; ${both}`);
  });

  // AFK-13961: a Do parked on a stored question names whose answer, as the path reads it for this reader.
  it("names whose answer a parked Do waits on: yours to that person, theirs by name to anyone else, an answer where nobody is named", () => {
    const parked = { ...todo, waitOn: { kind: "card" as const } };
    const title = (whose?: string) => reviveTitle(parked, { why: "wait" }, null, Date.now(), whose);
    expect(title("your")).toBe(`The Do is parked waiting on your answer in the Inbox. Revive resumes that conversation now; ${both}`);
    expect(title("Bo Lind's")).toBe(`The Do is parked waiting on Bo Lind's answer in the Inbox. Revive resumes that conversation now; ${both}`);
    expect(title("an")).toBe(`The Do is parked waiting on an answer in the Inbox. Revive resumes that conversation now; ${both}`);
  });

  it("says a paused cell's Revive goes past the pause, whatever ended the Do", () => {
    expect(reviveTitle(todo, { why: "parked", parked: "stalled" }, "local")).toBe("local is paused. Revive resumes this Do anyway.");
  });

  it("words Start, Start a fresh Do and an unresumed Revive", () => {
    expect(START_FRESH_TITLE).toBe("No Do on it can be resumed, so Start begins a new Do session on it.");
    expect(freshDoTitle("AFK-9")).toBe("Begins a new Do on AFK-9. The parked Do won't come back, and the transcript keeps the conversation readable.");
    expect(unresumedLine("AFK-9")).toBe("The parked Do couldn't be resumed, so a new Do started on AFK-9");
  });
});
