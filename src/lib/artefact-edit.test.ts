import { describe, expect, it } from "vitest";
import { asSent, editParts, merge3, pageAsRead, takeIn, withDiagrams } from "./artefact-edit";
import { lineRuns } from "./doc-delta";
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

describe("a diagram Confluence's editor lost (AFK-14755)", () => {
  const LOST = "[image: UNKNOWN_ATTACHMENT]";
  const lost = (page: string) => page.replace(`[image: ${diagramFile(FLOW)}]`, LOST);
  const changed = (page: string) =>
    editParts(PUBLISHED, page).parts.flatMap((p) => (p.kind === "hunk" ? p.lines.filter((l) => l.kind !== "same").map((l) => [l.kind, l.text]) : []));

  it("reads as no change on its own", () => {
    expect(editParts(PUBLISHED, lost(asSent(PUBLISHED))).parts).toEqual([]);
  });

  it("leaves the person's line alone in the same change as the diagram", () => {
    const page = lost(asSent(PUBLISHED)).replace(`${LOST}\n`, `${LOST}\n\nIt fans out to SMS.\n`);
    expect(lineRuns(asSent(PUBLISHED), page).filter((r) => r.kind === "change")).toHaveLength(1);
    expect(changed(page)).toEqual([
      ["add", "It fans out to SMS."],
      ["add", ""],
    ]);
  });

  it("pairs with the diagram, never with a line the person removed beside it", () => {
    const page = lost(asSent(PUBLISHED)).replace(`- Notifier\n\n${LOST}`, LOST);
    expect(lineRuns(asSent(PUBLISHED), page).filter((r) => r.kind === "change")).toHaveLength(1);
    expect(changed(page)).toEqual([
      ["del", "- Notifier"],
      ["del", ""],
    ]);
  });

  it("is taken in as afk's own diagram", () => {
    const taken = takeIn(PUBLISHED, lost(edited("placed.", "placed or dispatched.")), PUBLISHED);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(taken.text).toContain(`\`\`\`mermaid\n${FLOW}\n\`\`\``);
    expect(taken.text).not.toContain("UNKNOWN_ATTACHMENT");
  });

  it("stays as the page has it where the published version had no diagram there", () => {
    const page = asSent(PUBLISHED).replace("placed.\n", `placed.\n\n${LOST}\n`);
    expect(page).toContain(LOST);
    expect(pageAsRead(PUBLISHED, page)).toBe(page);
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

describe("taking the edit in, in the newest version's own words (AFK-14651)", () => {
  /** A newest version written in a style the converter doesn't keep: a relative link, `*` markers, `_emphasis_`, table padding. */
  const NEWEST = [
    "# Order notifications",
    "",
    "See [the runbook](./runbook.md) for _who_ is paged.",
    "",
    "* Order service",
    "* Notifier",
    "",
    "|Channel|Owner|",
    "|-|-|",
    "|SMS|Ops|",
    "",
    "Customers get an email when an order is placed.",
    "",
    "```mermaid",
    FLOW,
    "```",
    "",
    "SMS goes through the _same_ queue.",
    "",
  ].join("\n");

  /** The lines that differ between two texts, as `[removed, added]`. */
  const changed = (a: string, b: string) =>
    lineRuns(a, b).flatMap((r) => (r.kind === "change" ? [[r.removed.join(""), r.added.join("")]] : []));

  it("changes only the paragraph the person edited", () => {
    const page = asSent(NEWEST).replace("placed.", "placed or dispatched.");
    const taken = takeIn(NEWEST, page, NEWEST);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(changed(NEWEST, taken.text)).toEqual([
      ["Customers get an email when an order is placed.\n", "Customers get an email when an order is placed or dispatched.\n"],
    ]);
    expect(taken.text).toContain("See [the runbook](./runbook.md) for _who_ is paged.\n");
    expect(taken.text).toContain("* Order service\n* Notifier\n");
    expect(taken.text).toContain("|Channel|Owner|\n|-|-|\n|SMS|Ops|\n");
  });

  it("keeps the newest version's words beside a change of its own", () => {
    const published = NEWEST.replace("* Notifier", "* Mailer");
    const page = asSent(published).replace("placed.", "placed or dispatched.");
    const taken = takeIn(published, page, NEWEST);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(changed(NEWEST, taken.text)).toEqual([
      ["Customers get an email when an order is placed.\n", "Customers get an email when an order is placed or dispatched.\n"],
    ]);
  });

  it("sends a block the person changed part of as Confluence holds it", () => {
    const page = asSent(NEWEST).replace("- Notifier", "- Mailer");
    const taken = takeIn(NEWEST, page, NEWEST);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(changed(NEWEST, taken.text)).toEqual([["* Order service\n* Notifier\n", "- Order service\n- Mailer\n"]]);
  });

  it("drops a block Confluence is sent nothing of, as the plain merge does", () => {
    const newest = "_First._\n\n&nbsp;\n\nSee [the runbook](./runbook.md).\n";
    const page = asSent(newest).replace("See", "Read");
    const taken = takeIn(newest, page, newest);
    expect(taken).toEqual({ text: "_First._\n\nRead the runbook.\n" });
  });

  it("maps two blocks that are sent alike each to its own source", () => {
    const newest = "See [a](./a.md).\n\nSee [a](./b.md).\n\nLast.\n";
    const page = asSent(newest).replace("Last.", "Final.");
    const taken = takeIn(newest, page, newest);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    expect(taken.text).toBe("See [a](./a.md).\n\nSee [a](./b.md).\n\nFinal.\n");
  });

  it("puts a diagram back where the person copied it, beside the one kept", () => {
    const newest = "Intro.\n\n- one\n\n```mermaid\n" + FLOW + "\n```\n";
    const page = asSent(newest).replace("Intro.\n", `Intro.\n\n[image: ${diagramFile(FLOW)}]\n`);
    const taken = takeIn(newest, page, newest);
    if (!("text" in taken)) throw new Error(taken.clashes.join("; "));
    const fence = `\`\`\`mermaid\n${FLOW}\n\`\`\``;
    expect(taken.text).toBe(`Intro.\n\n${fence}\n\n- one\n\n${fence}\n`);
  });

  it("takes the plain merge where the kept source would reach Confluence otherwise", () => {
    const newest = "Para.\n\n    indented code\n";
    const page = asSent(newest).replace("Para.", "- Para.");
    const taken = takeIn(newest, page, newest);
    const plain = page.trimEnd() + "\n";
    expect(asSent("- Para.\n\n    indented code\n")).not.toBe(asSent(plain));
    expect(taken).toEqual({ text: plain });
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
