import { describe, expect, it } from "vitest";
import { NO_WAIT, readWaits, WAIT_RUBRIC, waitPromptFor } from "./todo-waits";

const own = { ref: "AFK-10" };

describe("readWaits", () => {
  it("reads the last WAITS line's refs, less one to the todo itself", () => {
    const said = 'Its proof is read once AFK-9 lands.\nWAITS: {"proves_after": ["afk-9", "AFK-10"]}';
    expect(readWaits(said, own)).toEqual({ anchor: null, windowHours: null, event: null, provesAfter: ["AFK-9"] });
  });

  it("reads no wait as a reading of none", () => {
    expect(readWaits('No wait.\nWAITS: {"proves_after": []}', own)).toEqual(NO_WAIT);
  });

  it("drops a malformed ref, and any anchor, window or event it still names (AFK-11672)", () => {
    expect(readWaits('WAITS: {"proves_after": ["not a ref"]}', own)).toEqual(NO_WAIT);
    expect(readWaits('WAITS: {"anchor": "install", "window_hours": 24, "event": "tech-lead", "proves_after": ["AFK-3"]}', own)).toEqual({
      anchor: null,
      windowHours: null,
      event: null,
      provesAfter: ["AFK-3"],
    });
    expect(readWaits('**WAITS:** {"anchor": "hub", "window_hours": 72, "event": "tech-lead", "proves_after": []}', own)).toEqual(NO_WAIT);
  });

  it("says nothing where no line parses", () => {
    expect(readWaits("It waits for AFK-9.", own)).toBeNull();
    expect(readWaits("WAITS: not json", own)).toBeNull();
  });
});

describe("waitPromptFor", () => {
  it("shows the product and the todo, with no places or events", () => {
    const prompt = waitPromptFor({ ref: "AFK-10", title: "Measure the hub", body: "Done when 72 h of the hub read it." }, { name: "afk" });
    expect(prompt).toContain("Product: afk");
    expect(prompt).not.toMatch(/Places|install:|Events:|tech-lead/);
    expect(prompt).toContain("Todo AFK-10: Measure the hub");
  });

  it("asks for proves-after refs alone, not gated on a live reading (AFK-11672)", () => {
    expect(WAIT_RUBRIC).toMatch(/PROVES AFTER/);
    expect(WAIT_RUBRIC).toMatch(/WAITS: \{"proves_after": \[refs\]\}/);
    expect(WAIT_RUBRIC).not.toMatch(/anchor|window_hours|"event"|stays open after landing/i);
  });
});
