import { describe, expect, it } from "vitest";
import { madeDraft } from "./loose-end-drafts";
import { onPlan, WINDOWS } from "./title-cut";

const product = { id: "p1", name: "Fixture" };
const desk = (title: string) => onPlan(title, { kind: "todo", ref: "FIX-99999" })[WINDOWS[0].key];

describe("a draft made from a held question (AFK-5298, AFK-11295)", () => {
  it("is titled by the work of answering it, carrying the question's opening sentence", () => {
    const made = madeDraft({ question: "Should the digest keep every note? It drops some today.", options: [{ label: "Yes" }, { label: "No" }] }, { ref: "FIX-12" }, product);
    expect(made.title).toBe("Answer a closed Do's question: Should the digest keep every note?");
    expect(made.body).toContain("Should the digest keep every note? It drops some today.");
    expect(made.made).toBe(true);
  });

  it("cuts a long question at a word, where Plan's row at a desk would cut it", () => {
    const made = madeDraft({ question: `${"Should the digest keep every note it gathers ".repeat(8).trim()}?`, options: [] }, { ref: "FIX-12" }, product);
    expect(made.title).toMatch(/^Answer a closed Do's question: Should the digest .*\w…$/);
    expect(desk(made.title)).toBe("shows whole");
  });
});
