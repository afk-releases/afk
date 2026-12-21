import { describe, expect, it } from "vitest";
import { asSent, editParts, merge3, takeIn, withDiagrams } from "./artefact-edit";
import { diagramFile } from "./connections/confluence-markdown";

const FLOW = "flowchart LR\n  A --> B";

/** A published version: a heading, two paragraphs, a list and a diagram. */
const PUBLISHED = [
  "# Order notifications",
  "",
  "Customers get an email when an order is placed.",
  "",
  "## Components",
  "",
  "- Order service",
  "- Notifier",
  "",
  "```mermaid",
  FLOW,
  "```",
  "",
  "SMS goes through the same queue.",
  "",
].join("\n");

/** The page as Confluence holds it after a person's edit of one line. */
const edited = (from: string, to: string) => asSent(PUBLISHED).replace(from, to);

describe("an edit made in Confluence, set beside the published version (AFK-14492)", () => {
  it("shows nothing where the page is as afk sent it", () => {
    expect(editParts(PUBLISHED, asSent(PUBLISHED)).parts).toEqual([]);
  });

  it("shows the person's edit alone", () => {
    const { parts } = editParts(PUBLISHED, edited("placed.", "placed or dispatched."));
    const changed = parts.flatMap((p) => (p.kind === "hunk" ? p.lines.filter((l) => l.kind !== "same") : []));
    expect(changed.map((l) => [l.kind, l.text])).toEqual([
      ["del", "Customers get an email when an order is placed."],
      ["add", "Customers get an email when an order is placed or dispatched."],
    ]);
  });
});

describe("taking the edit in (AFK-14492)", () => {
  const newest = PUBLISHED.replace("SMS goes through the same queue.", "SMS and push go through the same queue.");

  it("holds both the person's edit and the newest version's, and afk's own diagram", () => {
    const taken = takeIn(PUBLISHED, edited("placed.", "placed or dispatched."), newest);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(taken.text).toContain("placed or dispatched.");
    expect(taken.text).toContain("SMS and push go through the same queue.");
    expect(taken.text).toContain(`\`\`\`mermaid\n${FLOW}\n\`\`\``);
    expect(taken.text).not.toContain("[image:");
  });

  it("is refused where both changed the same line, naming it", () => {
    const taken = takeIn(PUBLISHED, edited("SMS goes", "Texts go"), newest);
    expect(taken).toEqual({ clashes: [expect.stringMatching(/^line \d+ \("SMS goes through the same queue\."\)$/)] });
  });

  it("takes a change both sides made alike once", () => {
    const same = PUBLISHED.replace("placed.", "placed or dispatched.");
    const taken = takeIn(PUBLISHED, edited("placed.", "placed or dispatched."), same);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(taken.text.match(/placed or dispatched\./g)).toHaveLength(1);
  });

  it("takes the page whole where the newest is the published version", () => {
    const page = edited("placed.", "placed or dispatched.");
    const taken = takeIn(PUBLISHED, page, PUBLISHED);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(asSent(taken.text)).toBe(page);
  });
});

describe("merge3", () => {
  it("clashes where both sides insert at the same place", () => {
    expect(merge3("a\nb\n", "a\nx\nb\n", "a\ny\nb\n")).toEqual({ clashes: ["line 2 (\"b\")"] });
  });

  it("takes an insertion beside the other side's change", () => {
    expect(merge3("a\nb\nc\n", "a\nB\nc\n", "a\nb\nc\nd\n")).toEqual({ text: "a\nB\nc\nd\n" });
  });

  it("takes a deletion on one side", () => {
    expect(merge3("a\nb\nc\n", "a\nc\n", "a\nb\nC\n")).toEqual({ text: "a\nC\n" });
  });
});

describe("withDiagrams", () => {
  it("puts back only a placeholder whose diagram a version holds", () => {
    const known = `[image: ${diagramFile(FLOW)}]\n`;
    const unknown = `[image: ${"0".repeat(64)}.png]\n`;
    expect(withDiagrams(known + unknown, [PUBLISHED])).toBe(`\`\`\`mermaid\n${FLOW}\n\`\`\`\n${unknown}`);
  });
});
