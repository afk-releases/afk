import { describe, expect, it } from "vitest";
import { mergeMessage, methodWords } from "./record";

/** The message afk writes on a squash or merge commit (AFK-10416). */
describe("mergeMessage", () => {
  const trailers = ["Afk-Todo: AFK-70", "Afk-Session: s-1"];

  it("titles the commit with the landing's what and the ref, then lists the subjects and afk's trailers", () => {
    expect(mergeMessage({ what: "Squash merges land", ref: "AFK-70", subjects: ["Add a (AFK-70)", "Add b (AFK-70)"], trailers })).toEqual({
      title: "Squash merges land (AFK-70)",
      body: "* Add a (AFK-70)\n* Add b (AFK-70)\n\nAfk-Todo: AFK-70\nAfk-Session: s-1",
    });
  });

  it("cuts a long what to fit 72 characters with the ref, counted as characters, and never carries the ref twice", () => {
    const long = mergeMessage({ what: `${"é".repeat(80)} (AFK-70)`, ref: "AFK-70", subjects: [], trailers: [] });
    expect([...long.title]).toHaveLength(72);
    expect(long.title).toMatch(/^é+… \(AFK-70\)$/);
    expect(mergeMessage({ what: "Done (AFK-70)", ref: "AFK-70", subjects: [], trailers: [] }).title).toBe("Done (AFK-70)");
  });

  it("credits each person after afk's trailers, once each by address (AFK-10844)", () => {
    const coAuthors = ["Priya Shah <priya@acme.test>", "Dave <dave@acme.test>", "Priya S <PRIYA@acme.test>"];
    expect(mergeMessage({ what: "Squash merges land", ref: "AFK-70", subjects: ["Add a (AFK-70)"], trailers, coAuthors }).body).toBe(
      "* Add a (AFK-70)\n\nAfk-Todo: AFK-70\nAfk-Session: s-1\nCo-authored-by: Priya Shah <priya@acme.test>\nCo-authored-by: Dave <dave@acme.test>",
    );
  });

  it("falls back on the newest subject where the landing has no what", () => {
    expect(mergeMessage({ what: null, ref: "AFK-70", subjects: ["Add a (AFK-70)", "Add b (AFK-70)"], trailers: [] }).title).toBe("Add b (AFK-70)");
    expect(mergeMessage({ what: " ", ref: "AFK-70", subjects: [], trailers: [] }).title).toBe("Landing of AFK-70 (AFK-70)");
  });

  it("names a merge commit as one", () => {
    expect([methodWords("rebase"), methodWords("squash"), methodWords("merge")]).toEqual(["rebase", "squash", "merge commit"]);
  });
});
