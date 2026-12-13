import { describe, expect, it } from "vitest";
import { createDoc, updateDoc } from "@/lib/store/bound/docs";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import CASES from "./doc-hub-ahead.cases.json";
import { ADDED_CAP, CHANGE_CAP, addedLines, docHubAheadPrompt, passagesAdded, docHubAheadRefusal, readAhead, sentencesAhead, type AddedLines } from "./doc-hub-ahead";

/**
 * Document lines that run ahead of the hub (AFK-10308): which lines a todo's
 * sessions added and still stand, how the reading is asked and read, and
 * that it fails open.
 */

let n = 0;

describe("the lines a todo's sessions added", () => {
  it("keeps what they added that still stands in the tree's documents, and nothing else", async () => {
    const product = await createProduct(`Ahead ${++n}`);
    const todo = await createTodo(product.id, "Change a", BY_HUMAN);
    const other = await createTodo(product.id, "Change b", BY_HUMAN);
    const one = await createSession("todo", todo.id, "Do");
    const two = await createSession("todo", todo.id, "Do, revived");
    const stranger = await createSession("todo", other.id, "Do");
    const doc = await createDoc({ productId: product.id }, "Guide", "Old line.\n\nKept line.\n", "", null);
    await updateDoc(doc.id, { content: "Old line.\n\nKept line.\nThe Do's first line.\nThe Do's reworded line.\n" }, one.id);
    // Another session's edit between the todo's two: not the todo's to answer for.
    await updateDoc(doc.id, { content: "Old line.\n\nKept line.\nThe Do's first line.\nThe Do's reworded line.\nA stranger's line.\n" }, stranger.id);
    await updateDoc(doc.id, { content: "Old line.\n\nKept line.\nThe Do's first line.\nThe Do's reworded line.\nA stranger's line.\nThe revived Do's line.\n" }, two.id);
    // A sweep rewords one of the Do's lines after it: what no longer stands is not read.
    await updateDoc(doc.id, { content: "Old line.\n\nKept line.\nThe Do's first line.\nFrom the hub delivery, the reworded line.\nA stranger's line.\nThe revived Do's line.\n" }, null);
    // A document of the todo's own is no document of the tree's.
    await createDoc({ todoId: todo.id }, "Notes", "A note on the todo.\n", "", one.id);
    const made = await createDoc({ productId: product.id }, "New", "# New\n\nA new page's line.\n", "", two.id);
    const got = await addedLines(todo.id);
    // Each passage's context holds its paragraph's lines before it, whoever wrote them, the sweep's tie among them (AFK-14003).
    expect(got.sort((a, b) => a.title.localeCompare(b.title))).toEqual([
      { documentId: doc.id, title: "Guide", lines: ["The Do's first line.", "The revived Do's line."], contexts: ["Old line.\n\nKept line.", "Old line.\n\nKept line.\nThe Do's first line.\nFrom the hub delivery, the reworded line.\nA stranger's line."] },
      { documentId: made.id, title: "New", lines: ["# New", "A new page's line."], contexts: ["", "# New"] },
    ]);
    expect(await addedLines(other.id)).toEqual([{ documentId: doc.id, title: "Guide", lines: ["A stranger's line."], contexts: ["Old line.\n\nKept line.\nThe Do's first line.\nFrom the hub delivery, the reworded line."] }]);
  });

  it("joins lines that stand next to each other into one passage, so a wrapped sentence reads whole", async () => {
    const product = await createProduct(`Ahead ${++n}`);
    const todo = await createTodo(product.id, "Wrap", BY_HUMAN);
    const one = await createSession("todo", todo.id, "Do");
    const doc = await createDoc({ productId: product.id }, "Wrapped", "Before.\n\nAfter.\n", "", null);
    await updateDoc(doc.id, { content: "Before.\n\nA route never\ncloses a loop.\nAfter.\n\nA last line.\n" }, one.id);
    const got = await addedLines(todo.id);
    expect(got).toEqual([{ documentId: doc.id, title: "Wrapped", lines: ["A route never\ncloses a loop.", "A last line."], contexts: ["Before.", "Before."] }]);
    expect(readAhead("1: A route never closes a loop.", got)).toEqual([{ documentId: doc.id, title: "Wrapped", sentence: "A route never closes a loop." }]);
    // A quote the reading wrapped over two lines reads as the one sentence.
    expect(readAhead("1: A route never\ncloses a loop.", got)).toEqual([{ documentId: doc.id, title: "Wrapped", sentence: "A route never closes a loop." }]);
  });

  it("shows each passage with the heading over it, its section's opening paragraph and its own paragraph's lines before it, as context", () => {
    const was = "# Guide\n\n## Routes\n\n**Routes from AFK-1's delivery.** Each route is told once.\n\n1. A first item.\n2. A second item.\n\n## Other\n\nUntouched.\n";
    const now = "# Guide\n\n## Routes\n\n**Routes from AFK-1's delivery.** Each route is told once.\n\n1. A first item.\n2. A second item.\n3. A route never closes a loop.\n\nA new paragraph.\n\n## Other\n\nUntouched.\n";
    const got = passagesAdded([2], (v) => (v === 1 ? was : now), now);
    // Every item before the passage, not the first alone: a clause on "2." would go on into "3." unseen (AFK-14003).
    expect(got).toEqual([
      { text: "3. A route never closes a loop.", context: "## Routes\n\n**Routes from AFK-1's delivery.** Each route is told once.\n\n1. A first item.\n2. A second item." },
      { text: "A new paragraph.", context: "## Routes\n\n**Routes from AFK-1's delivery.** Each route is told once." },
    ]);
    const { prompt } = docHubAheadPrompt({ messages: [], paths: [] }, [{ documentId: "d", title: "Guide", lines: got.map((p) => p.text), contexts: got.map((p) => p.context) }]);
    expect(prompt).toContain("<context>\n## Routes\n\n**Routes from AFK-1's delivery.** Each route is told once.\n\n1. A first item.\n2. A second item.\n</context>\n<added>\n3. A route never closes a loop.\n</added>\n<context>\n## Routes");
    // Context is never refused: a quote of it refuses nothing.
    expect(readAhead("1: Each route is told once.", [{ documentId: "d", title: "Guide", lines: got.map((p) => p.text), contexts: got.map((p) => p.context) }])).toEqual([]);
  });

  it("shows a heading, section opening or lead the versions added as context to the passages under it too (AFK-13102)", () => {
    const was = "# Guide\n\nOld opening.\n\n## Old\n\nUntouched.\n";
    const now = "# Guide\n\nOld opening.\n\n## Old\n\nUntouched.\n\n## Runs\n\nFrom the hub delivery that carries AFK-1's change, a run is its own.\n\n- It keeps a code.\n\n**A lead from that delivery.** It goes on\nonto a wrapped line.\nStill the lead's paragraph.\n";
    // Version 2 added the section, and a stranger's version 3 wrapped the lead onto a line of its own, so the lead's paragraph is two passages.
    const v2 = now.replace("onto a wrapped line.\n", "");
    const got = passagesAdded([2], (v) => (v === 1 ? was : v2), now);
    expect(got).toEqual([
      { text: "## Runs", context: "Old opening.\n\n## Old\n\nUntouched." },
      { text: "From the hub delivery that carries AFK-1's change, a run is its own.", context: "Old opening.\n\n## Runs" },
      { text: "- It keeps a code.", context: "Old opening.\n\n## Runs\n\nFrom the hub delivery that carries AFK-1's change, a run is its own." },
      { text: "**A lead from that delivery.** It goes on", context: "Old opening.\n\n## Runs\n\nFrom the hub delivery that carries AFK-1's change, a run is its own." },
      // The stranger's wrapped line too: the lead alone would hide a clause the wrap carried (AFK-14003).
      { text: "Still the lead's paragraph.", context: "Old opening.\n\n## Runs\n\nFrom the hub delivery that carries AFK-1's change, a run is its own.\n\n**A lead from that delivery.** It goes on\nonto a wrapped line." },
    ]);
  });

  it("shows a hard-wrapped paragraph's lines before the passage, where another session's clause sits on its second line (AFK-14003)", () => {
    // AFK-13479's shape: the todo wrote the paragraph, a sweep reworded its clause onto lines 2 to 4, and the todo then wrote on from line 5.
    const v1 = "## Tools\n\nA tool is one row.\n\nOnly a yes writes one.\n";
    const v2 = "## Tools\n\nA tool is one row.\n\nOnly a yes writes one. From\nthe `hub` delivery that carries AFK-1's change, one other yes does, once:\na person's Accept of an amendment.\n";
    const v3 = v2.replace("AFK-1's change, one other yes does, once:", "AFK-1's second landing, its\ndeclaration, one other\nyes does, once:");
    const v4 = v3.replace("a person's Accept of an amendment.", "a person's Accept of an amendment. From that same delivery, a set_tool writes it.");
    const texts = ["", v1, v2, v3, v4];
    const got = passagesAdded([2, 4], (v) => texts[v], v4);
    expect(got.map((p) => p.text)).toEqual(["From", "a person's Accept of an amendment. From that same delivery, a set_tool writes it."]);
    // Its first line alone showed "Only a yes writes one. From" and never the clause the passage goes on from.
    expect(got[1].context).toBe("## Tools\n\nA tool is one row.\n\nOnly a yes writes one. From\nthe `hub` delivery that carries AFK-1's second landing, its\ndeclaration, one other\nyes does, once:");
  });

  it("cuts a paragraph's lines before the passage from their start, as any other piece", () => {
    const before = Array.from({ length: 30 }, (_, i) => `- Item ${i} of a long list, which goes on for a while.`);
    const was = `Intro.\n\nA list:\n${before.join("\n")}\n`;
    const now = `${was}- A route never closes a loop.\n`;
    const [got] = passagesAdded([2], (v) => (v === 1 ? was : now), now);
    expect(got.text).toBe("- A route never closes a loop.");
    expect(got.context).toBe(`Intro.\n\n${`A list:\n${before.join("\n")}`.slice(0, 1_200)} …`);
  });

  it("shows a new document's opening to every passage under a later heading, once, and never to itself", () => {
    const now = "**From the hub delivery that carries AFK-1's change**, a tool lists\nwhat a sweep works through.\n\n## What it lists\n\nFor one product, oldest first:\n\n- Each landing.\n";
    const got = passagesAdded([1], (v) => (v === 1 ? now : ""), now);
    const one = (text: string) => got.find((p) => p.text === text)?.context;
    // A new document is one passage per paragraph, each read on its own.
    expect(got.map((p) => p.text)).toEqual(["**From the hub delivery that carries AFK-1's change**, a tool lists\nwhat a sweep works through.", "## What it lists", "For one product, oldest first:", "- Each landing."]);
    // The opening is no context of its own passage.
    expect(one("**From the hub delivery that carries AFK-1's change**, a tool lists\nwhat a sweep works through.")).toBe("");
    const opening = "**From the hub delivery that carries AFK-1's change**, a tool lists\nwhat a sweep works through.";
    expect(one("## What it lists")).toBe(opening);
    expect(one("For one product, oldest first:")).toBe(`${opening}\n\n## What it lists`);
    expect(one("- Each landing.")).toBe(`${opening}\n\n## What it lists\n\nFor one product, oldest first:`);
    // Under a lone title the opening is the title's section's too, and shown once; a passage starting inside it sees only the lines before it.
    const titled = "# Sweep\n\nFrom the hub delivery that carries AFK-1's change, it lists\nwhat a sweep reads.\n\nA second paragraph.\n";
    const inside = passagesAdded([2], (v) => (v === 1 ? titled.replace("what a sweep reads.\n", "").replace("A second paragraph.\n", "") : titled), titled);
    expect(inside).toEqual([
      { text: "what a sweep reads.", context: "# Sweep\n\nFrom the hub delivery that carries AFK-1's change, it lists" },
      { text: "A second paragraph.", context: "# Sweep\n\nFrom the hub delivery that carries AFK-1's change, it lists\nwhat a sweep reads." },
    ]);
  });

  it("reads a line a version appended to a sentence at a time: only its new sentences are the passage, the older ones its context", () => {
    const was = "## Copies\n\n- **Kept copies.** A copy at main is kept (AFK-1). From the `hub` delivery that carried AFK-2's change, a copy ends at 24 h.\n";
    const now = "## Copies\n\n- **Kept copies.** A copy at main is kept (AFK-1). From the `hub` delivery that carried AFK-2's change, a copy ends at 24 h. A full copy keeps its kubeconfig.\n\nA new paragraph. It says two things.\n";
    const got = passagesAdded([2], (v) => (v === 1 ? was : now), now);
    expect(got).toEqual([
      { text: "A full copy keeps its kubeconfig.", context: "## Copies\n\n- **Kept copies.** A copy at main is kept (AFK-1). From the `hub` delivery that carried AFK-2's change, a copy ends at 24 h. …" },
      { text: "A new paragraph. It says two things.", context: "## Copies\n\n- **Kept copies.** A copy at main is kept (AFK-1). From the `hub` delivery that carried AFK-2's change, a copy ends at 24 h. A full copy keeps its kubeconfig." },
    ]);
    const docs = [{ documentId: "d", title: "Copies", lines: got.map((p) => p.text), contexts: got.map((p) => p.context) }];
    // An older sentence on the line is context, so a quote of it refuses nothing; the appended one still refuses.
    expect(readAhead("1: A copy at main is kept (AFK-1).", docs)).toEqual([]);
    expect(readAhead("1: A full copy keeps its kubeconfig.", docs)).toEqual([{ documentId: "d", title: "Copies", sentence: "A full copy keeps its kubeconfig." }]);
    // A version that only moved an older sentence onto another line adds nothing.
    const split = "Intro.\n\nOne older. Two older.\n";
    const moved = "Intro.\n\nTwo older.\n\nOne older.\n";
    expect(passagesAdded([2], (v) => (v === 1 ? split : moved), moved)).toEqual([]);
  });

  it("keeps a sentence the todo's first version added as its own after a later version edits the same line", () => {
    const texts = ["", "Intro.\n\nOld one. Old two.\n", "Intro.\n\nOld one. Old two. Mine first.\n", "Intro.\n\nOld one. Old two, reworded. Mine first. Mine second.\n"];
    const got = passagesAdded([2, 3], (v) => texts[v], texts[3]);
    expect(got).toEqual([{ text: "Old two, reworded. Mine first. Mine second.", context: "Intro.\n\nOld one. … … …" }]);
  });

  it("still reads the todo's sentence on a line another session rewrote since, that session's words as context", () => {
    const texts = ["", "Intro.\n\nOld one. Old two.\n", "Intro.\n\nOld one. Old two. Mine.\n", "Intro.\n\nOld one, from the `hub` delivery that carried AFK-1. Old two. Mine.\n"];
    expect(passagesAdded([2], (v) => texts[v], texts[3])).toEqual([{ text: "Mine.", context: "Intro.\n\nOld one, from the `hub` delivery that carried AFK-1. Old two. …" }]);
  });

  it("reads a changed line inside a hard-wrapped paragraph by its sentences too", () => {
    const was = "Intro.\n\nA wrapped paragraph that\nruns on. Its last line stands.\n";
    const now = "Intro.\n\nA wrapped paragraph that\nruns on. Its last line stands. A route never closes a loop.\n";
    const got = passagesAdded([2], (v) => (v === 1 ? was : now), now);
    expect(got).toEqual([{ text: "A route never closes a loop.", context: "Intro.\n\nA wrapped paragraph that\n\nruns on. Its last line stands. …" }]);
  });

  it("reads a sentence another session wrote between the todo's versions as context, not the todo's", () => {
    const texts = ["", "Intro.\n", "Intro.\nMine.\n", "Intro.\nMine. Theirs.\n", "Intro.\nMine. Theirs. Mine two.\n"];
    expect(passagesAdded([2, 4], (v) => texts[v], texts[4])).toEqual([{ text: "Mine. Mine two.", context: "Intro.\n\n… Theirs. …" }]);
  });

  it("reads a sentence the document held before the todo as context when a version moves it onto another line", () => {
    const was = "One. Two.\n\nMiddle.\n\nThree.\n";
    const now = "One.\n\nMiddle.\n\nThree. Two. Mine.\n";
    expect(passagesAdded([2], (v) => (v === 1 ? was : now), now)).toEqual([{ text: "Mine.", context: "One.\n\nThree. Two. …" }]);
  });

  it("reads a list item whole where only its number stood before, as a list's \"2.\" does", () => {
    const was = "1. One.\n2. Two.\n\nSteps:\n";
    const now = "1. One.\n2. Two.\n\nSteps:\n2. A route never closes a loop.\n";
    expect(passagesAdded([2], (v) => (v === 1 ? was : now), now)).toEqual([{ text: "2. A route never closes a loop.", context: "1. One.\n2. Two.\n\nSteps:" }]);
  });

  it("cuts a long line's older sentences in the context as any other piece of it", () => {
    const old = `An old sentence ${"that goes on ".repeat(120)}to its end.`;
    const was = `Intro.\n\n${old}\n`;
    const now = `Intro.\n\n${old} Mine.\n`;
    const [got] = passagesAdded([2], (v) => (v === 1 ? was : now), now);
    expect(got.text).toBe("Mine.");
    expect(got.context).toBe(`Intro.\n\n${`${old} …`.slice(0, 1_200)} …`);
  });
});

const DOCS: AddedLines[] = [
  { documentId: "d1", title: "Pinned copies", lines: ["A full copy named as `main` is kept while its commit is on main.  It ends at the next landing."] },
  { documentId: "d2", title: "Routes", lines: ["A route never closes a loop."] },
];

describe("reading the lines", () => {
  it("quotes the change and each document between markers, numbered", () => {
    const { prompt, cut } = docHubAheadPrompt({ messages: ["pinned_copy keeps a main copy (AFK-1)\n\nBody."], paths: ["src/lib/tools/land.ts"] }, DOCS);
    expect(cut).toBe(false);
    expect(prompt).toMatch(/^<change>\n<commit>\npinned_copy keeps a main copy \(AFK-1\)\n\nBody\.\n<\/commit>\n<paths>\nsrc\/lib\/tools\/land\.ts\n<\/paths>\n<\/change>/);
    expect(prompt).toContain('<document n="2" title="Routes">\n<added>\nA route never closes a loop.\n</added>\n</document>');
  });

  it("says where the change or the passages were cut to fit, and keeps the change's markers whole", () => {
    expect(docHubAheadPrompt({ messages: ["m"], paths: [] }, DOCS)).toMatchObject({ cut: false, changeCut: false });
    const long = docHubAheadPrompt({ messages: ["x".repeat(CHANGE_CAP)], paths: ["a.ts"] }, DOCS);
    expect(long.changeCut).toBe(true);
    expect(long.prompt).toMatch(/x\n…\n<\/change>/);
    expect(docHubAheadPrompt({ messages: [], paths: [] }, [{ documentId: "d", title: "Big", lines: ["y".repeat(ADDED_CAP + 1)] }]).cut).toBe(true);
  });

  it("refuses only a sentence that stands in the document it numbers, whitespace folded", () => {
    expect(readAhead("NONE", DOCS)).toEqual([]);
    expect(readAhead(" none.\n", DOCS)).toEqual([]);
    expect(readAhead("1: A full copy named as `main` is kept while its commit is on main.\n2: A route never closes a loop.", DOCS)).toEqual([
      { documentId: "d1", title: "Pinned copies", sentence: "A full copy named as `main` is kept while its commit is on main." },
      { documentId: "d2", title: "Routes", sentence: "A route never closes a loop." },
    ]);
    // A quote of a line since reworded, or under the wrong number, refuses nothing.
    expect(readAhead("2: A full copy named as `main` is kept while its commit is on main.\n3: Anything.", DOCS)).toEqual([]);
  });

  it("reads nothing from an answer in no shape it reads", () => {
    expect(readAhead("Not logged in · Please run /login", DOCS)).toBeNull();
    expect(readAhead("", DOCS)).toBeNull();
    expect(readAhead("and that's all\n1: A route never closes a loop.", DOCS)).toBeNull();
  });

  it("makes no call, and says nothing, with no account to run on, and asks nothing where nothing was added", async () => {
    expect(await sentencesAhead({ messages: [], paths: [] }, DOCS, { account: null })).toBeNull();
    expect(await sentencesAhead({ messages: [], paths: [] }, [], { account: null })).toEqual([]);
  });

  it("names each document and sentence in its refusal, and how to reword it", () => {
    const words = docHubAheadRefusal([{ documentId: "d2", title: "Routes", sentence: "A route never closes a loop." }]);
    expect(words).toMatch(/^A sentence your sessions added to afk's documents under this todo states .*in \*Routes\* \(doc d2\): "A route never closes a loop\."\. No Verify was asked for\./);
    expect(words).toContain("From the `hub` delivery that carries <your ref>'s change");
    expect(words).toMatch(/Where a sentence states what runs from a commit rather than in the hub's server \(.*a copy of afk\), it holds from the landing: tie it "at a commit carrying <your ref>" instead\.$/);
  });
});

describe("the reading's labelled rounds (`doc-hub-ahead.cases.json`)", () => {
  const fold = (t: string) => t.replace(/\s+/g, " ").trim();
  it("hold each sighting as two rounds, at the ask and as the sweep left it, or a refusal it shouldn't have made or a held-out round at the ask alone, every passage labelled once", () => {
    const byRef = Map.groupBy(CASES, (c) => c.ref);
    const [alone, paired] = [[...byRef.values()].filter((r) => r.length === 1), [...byRef.values()].filter((r) => r.length > 1)];
    // A passing ask round stands alone (AFK-13102): a sweep round would only pass it again. So does a held-out ask round of ordinary use, drawn by its date rather than from a sighting (AFK-14003).
    for (const [c] of alone) expect(c.kind, c.ref).toBe("at the ask");
    for (const [c] of alone) if (!c.heldOut) expect(c.label, c.ref).toBe("pass");
    for (const rounds of paired) expect(rounds.map((c) => c.kind).sort(), rounds[0].ref).toEqual(["as the sweep left it", "at the ask"]);
    for (const c of CASES) {
      const keys = c.labels.map((l) => `${l.doc}/${l.passage}`);
      expect(new Set(keys).size, c.name).toBe(keys.length);
      expect(keys.sort(), c.name).toEqual(c.docs.flatMap((d, i) => d.lines.map((_, j) => `${i + 1}/${j}`)).sort());
      expect(c.label, c.name).toBe(c.labels.some((l) => l.label === "refuse") ? "refuse" : "pass");
      for (const l of c.labels) if (l.label === "refuse") expect(fold(c.docs[l.doc - 1].lines[l.passage]), `${c.name} ${l.doc}/${l.passage}`).toContain(fold(l.sentence ?? "-"));
    }
  });

  it("read back each refuse sentence, and none from NONE", () => {
    for (const c of CASES) {
      const refuse = c.labels.filter((l) => l.label === "refuse");
      const said = refuse.length ? refuse.map((l) => `${l.doc}: ${l.sentence}`).join("\n") : "NONE";
      expect(readAhead(said, c.docs)?.length, c.name).toBe(refuse.length);
    }
  });
});
