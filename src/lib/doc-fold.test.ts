import { describe, expect, it } from "vitest";
import { foldedProse } from "./doc-fold";

describe("foldedProse (AFK-1996)", () => {
  it("is the first paragraph of a document that opens with one", () => {
    expect(foldedProse("Drafted by [a plan](doc:d1), **Decided** 20.\nBrought on.\n\nMore.")).toBe(
      "Drafted by [a plan](doc:d1), **Decided** 20.\nBrought on.",
    );
  });

  it("drops a heading whose prose follows on the next line, with no blank line between", () => {
    const architecture = [
      "# Architecture",
      "The integration tier's fixture Architecture. Nothing here is real.",
      "",
      "## Context",
    ].join("\n");
    expect(foldedProse(architecture)).toBe("The integration tier's fixture Architecture. Nothing here is real.");
  });

  it("never reads a fence's lines as prose, a blank line inside it included", () => {
    const fenced = ["## Context", "", "```mermaid", "C4Context", "", "title Fixture", "```", "", "Who uses it."].join("\n");
    expect(foldedProse(fenced)).toBe("Who uses it.");
  });

  it("passes over a ~~~ fence", () => {
    expect(foldedProse("~~~\ncode\n\nmore\n~~~\n\nAfter.")).toBe("After.");
  });

  it("passes over rules and tables", () => {
    expect(foldedProse("---\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter.")).toBe("After.");
  });

  it("passes over a paragraph that is only an image, an asset or a design link", () => {
    expect(foldedProse("![A still](asset:a1)\n\nAfter.")).toBe("After.");
    expect(foldedProse("[The screen](asset:a2)\n\nAfter.")).toBe("After.");
    expect(foldedProse("[Checkout](design:d1@2#board.html)\n![x](https://example.com/x.png)\n\nAfter.")).toBe("After.");
    expect(foldedProse("See [the screen](design:d1) drawn.")).toBe("See [the screen](design:d1) drawn.");
  });

  it("keeps a fence that follows prose out of the fold", () => {
    expect(foldedProse("Lead line.\n```\ncode\n```")).toBe("Lead line.");
  });

  it("is empty where there is no prose", () => {
    expect(foldedProse("")).toBe("");
    expect(foldedProse("# Only a title\n\n```\nx\n```")).toBe("");
    expect(foldedProse("# A title\n\n![x](asset:a1)")).toBe("");
  });
});
