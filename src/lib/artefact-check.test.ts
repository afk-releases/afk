import { describe, expect, it } from "vitest";
import { artefactFindings, artefactRefusal } from "./artefact-check";

/**
 * AFK-14482. What an artefact may not hold, each named with its line: a ref
 * under any prefix afk mints, a link into afk, raw HTML and a markdown
 * image. What reaches a reader as text inside code is still read for refs
 * and links, and never for HTML or images.
 */

const PREFIXES = ["AFK", "ACME"];
const UUID = "26a73337-8e51-49b4-99c0-75f687c6cc66";

describe("an artefact's write check", () => {
  it("passes a clean high-level design", () => {
    const content = [
      "## Context",
      "",
      "Customers get an email when an order is placed. See <https://example.com/orders> and [the runbook](https://example.com/run).",
      "",
      "| Part | Runs on |",
      "|---|---|",
      "| Notifier | Lambda |",
      "",
      "Mail ops@example.com about UTF-8 and GPT-4.",
    ].join("\n");
    expect(artefactFindings({ title: "High-level design: orders", description: "How customers hear", content }, PREFIXES)).toEqual([]);
  });

  it("names each ref under a prefix afk mints, the default's included, with its line", () => {
    const content = "Intro.\nAs decided in AFK-12, and acme-7.\nThen TODO-3.";
    expect(artefactFindings({ content }, PREFIXES)).toEqual([
      { where: "line 2", what: "AFK-12, a ref afk mints" },
      { where: "line 2", what: "ACME-7, a ref afk mints" },
      { where: "line 3", what: "TODO-3, a ref afk mints" },
    ]);
  });

  it("names a doc:, design: or event: link, bare or in a markdown link", () => {
    const content = `See [the plan](doc:${UUID}).\nThe design is design:${UUID}@3.\nPer event:125633982.`;
    expect(artefactFindings({ content }, PREFIXES).map((f) => `${f.where} ${f.what}`)).toEqual([
      `line 1 doc:${UUID}, a link into afk`,
      `line 2 design:${UUID}, a link into afk`,
      "line 3 event:125633982, a link into afk",
    ]);
  });

  it("names raw HTML and a markdown image, but not an autolink or either inside code", () => {
    const content = [
      "<div>boxed</div>",
      "A line with a <br/> in it.",
      "<!-- a comment -->",
      "![diagram](https://example.com/x.png)",
      "![ref image][one]",
      "Inline `<span>` and `![x](y)` are text.",
      "```html",
      "<script>ok in a fence</script>",
      "![x](https://example.com/y.png)",
      "AFK-9 still counts in a fence",
      "```",
      "<https://example.com/fine> and <ops@example.com>",
    ].join("\n");
    expect(artefactFindings({ content }, PREFIXES).map((f) => `${f.where} ${f.what}`)).toEqual([
      "line 1 <div>, raw HTML",
      "line 1 </div>, raw HTML",
      "line 2 <br/>, raw HTML",
      "line 3 <!--, raw HTML",
      "line 4 ![diagram](…, a markdown image",
      "line 5 ![ref image][…, a markdown image",
      "line 10 AFK-9, a ref afk mints",
    ]);
  });

  it("reads a fence closed only by a marker as long as its opener", () => {
    const content = ["````", "```", "<b>text</b>", "````", "<b>markup</b>"].join("\n");
    expect(artefactFindings({ content }, PREFIXES).map((f) => f.where)).toEqual(["line 5", "line 5"]);
  });

  it("reads the title and the description as well as the content", () => {
    expect(artefactFindings({ title: "ADR for AFK-5", description: "<i>why</i>", content: "" }, PREFIXES)).toEqual([
      { where: "title", what: "AFK-5, a ref afk mints" },
      { where: "description", what: "<i>, raw HTML" },
      { where: "description", what: "</i>, raw HTML" },
    ]);
  });

  it("refuses in words naming every finding and that nothing was written", () => {
    const words = artefactRefusal([{ where: "line 2", what: "AFK-12, a ref afk mints" }, { where: "line 4", what: "<div>, raw HTML" }]);
    expect(words).toContain("line 2: AFK-12, a ref afk mints; line 4: <div>, raw HTML.");
    expect(words).toMatch(/Nothing was written\.$/);
    expect(words).toContain("Say what each one says in words of its own, leave raw HTML and images out, and write it again.");
  });
});
