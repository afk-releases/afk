import { describe, expect, it } from "vitest";
import type { YieldEpicGroup } from "@/lib/domain/route-contracts";
import type { ExplorationYield } from "@/lib/domain/todos";
import { docVerb, documentsLine, epicBlockLine, filedHereLine, yieldBlocks } from "./ExplorationDetails";

/* AFK-233: how the Documents section says what a session did. */
describe("docVerb", () => {
  it("says each thing done, with its count", () => {
    expect(docVerb({ written: true, edits: 0, moves: 0 })).toBe("written");
    expect(docVerb({ written: false, edits: 2, moves: 0 })).toBe("edited twice");
    expect(docVerb({ written: true, edits: 3, moves: 1 })).toBe("written, edited 3 times, moved");
  });
});

describe("documentsLine", () => {
  it("counts each document once, by the most done to it", () => {
    expect(documentsLine([])).toBeNull();
    expect(
      documentsLine([
        { written: true, edits: 4, moves: 0 },
        { written: true, edits: 0, moves: 0 },
        { written: false, edits: 1, moves: 1 },
        { written: false, edits: 0, moves: 1 },
      ]),
    ).toBe("2 written · 1 edited · 1 moved");
  });

  /* AFK-234: a draft this session keeps is counted as one, whatever was done to it. */
  it("counts its own drafts first, and another exploration's by what was done", () => {
    expect(
      documentsLine([
        { written: true, edits: 2, moves: 0, where: { kind: "session", own: true, record: false, plan: false } },
        {
          written: false,
          edits: 1,
          moves: 0,
          where: { kind: "session", own: false, record: false, plan: false },
        },
        { written: true, edits: 0, moves: 0, where: { kind: "product", name: "afk" } },
      ]),
    ).toBe("1 draft · 1 written · 1 edited");
  });

  /* AFK-100: a record this session keeps is counted as one too, and apart from
     a draft — the line is what the two kinds look like side by side. */
  it("counts its own records apart from its drafts", () => {
    expect(
      documentsLine([
        { written: true, edits: 3, moves: 0, where: { kind: "session", own: true, record: true, plan: false } },
        { written: true, edits: 0, moves: 0, where: { kind: "session", own: true, record: false, plan: false } },
        { written: true, edits: 0, moves: 0, where: { kind: "product", name: "afk" } },
      ]),
    ).toBe("1 draft · 1 record · 1 written");
  });

  /* AFK-1318: a plan this session made is counted apart from its drafts and
     records, between the two. */
  it("counts its own plans between its drafts and its records", () => {
    expect(
      documentsLine([
        { written: true, edits: 0, moves: 0, where: { kind: "session", own: true, record: true, plan: false } },
        { written: true, edits: 0, moves: 0, where: { kind: "session", own: true, record: false, plan: true } },
        { written: true, edits: 0, moves: 0, where: { kind: "session", own: true, record: false, plan: true } },
        { written: true, edits: 0, moves: 0, where: { kind: "session", own: true, record: false, plan: false } },
      ]),
    ).toBe("1 draft · 2 plans · 1 record");
  });
});

/* AFK-1592: the yield laid out by epic. */
describe("yieldBlocks", () => {
  const row = (ref: string, state: "open" | "closed") =>
    ({ todo: { id: `id-${ref}`, ref, title: ref, state, outcome: state === "closed" ? "done" : null } }) as unknown as ExplorationYield;
  const group = (ref: string, filed: string[], created = false) =>
    ({ epic: { ref }, progress: { members: 0, open: 0, done: 0, inFlight: 0 }, created, filed }) as unknown as YieldEpicGroup;

  it("puts each filed todo in its epic's block, open and done apart, and the rest last", () => {
    const todos = [row("A-1", "open"), row("A-2", "closed"), row("A-3", "closed"), row("A-4", "open"), row("A-5", "closed")];
    const { blocks, loose } = yieldBlocks({
      todos,
      groups: [group("E-1", ["A-1", "A-2"], true), group("E-2", ["A-3", "A-4"]), group("E-3", [], true)],
    });
    expect(blocks.map((b) => [b.group.epic.ref, b.open.map((r) => r.todo.ref), b.closed.map((r) => r.todo.ref)])).toEqual([
      ["E-1", ["A-1"], ["A-2"]],
      ["E-2", ["A-4"], ["A-3"]],
      // An epic it made with nothing of its own in it still has its block.
      ["E-3", [], []],
    ]);
    expect(loose.map((r) => r.todo.ref)).toEqual(["A-5"]);
  });

  it("drops a ref the reader was not sent from its block", () => {
    const { blocks, loose } = yieldBlocks({ todos: [row("A-1", "open")], groups: [group("E-1", ["A-1", "HID-1"])] });
    expect(blocks[0].open.map((r) => r.todo.ref)).toEqual(["A-1"]);
    expect(loose).toEqual([]);
  });

  it("says the whole epic and this exploration's share of it", () => {
    expect(epicBlockLine({ members: 24, open: 2, done: 22, inFlight: 1 })).toBe("22 of 24 done · 2 open");
    expect(epicBlockLine({ members: 3, open: 0, done: 3, inFlight: 0 })).toBe("3 of 3 done");
    expect(epicBlockLine({ members: 0, open: 0, done: 0, inFlight: 0 })).toBeNull();
    expect(filedHereLine({ open: [row("A-1", "open")], closed: Array.from({ length: 11 }, (_, i) => row(`B-${i}`, "closed")) })).toBe(
      "filed here: 11 of 12 done",
    );
    expect(filedHereLine({ open: [], closed: [] })).toBeNull();
  });
});
