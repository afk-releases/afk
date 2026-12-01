import { describe, expect, it } from "vitest";
import type { ActivityColumn } from "@/lib/domain/todos";
import { TODO_WAIT_KINDS, WAIT_KINDS, type TodoWaitKind } from "@/lib/wait-kinds";
import { ACTIVITY_COLUMN_EMPTY, ACTIVITY_COLUMN_HINT, ACTIVITY_COLUMN_LABEL } from "./activity-words";

describe("an empty column (AFK-1991)", () => {
  it("says what shows there, and when, for every column", () => {
    for (const column of Object.keys(ACTIVITY_COLUMN_LABEL) as (keyof typeof ACTIVITY_COLUMN_LABEL)[]) {
      expect(ACTIVITY_COLUMN_EMPTY[column]).toMatch(/^A todo shows here (while|once) .+\.$/);
    }
  });
});

describe("the Waiting on people hint (AFK-6524)", () => {
  it("names each wait a card there can stand on, and never the sitting", () => {
    expect(ACTIVITY_COLUMN_HINT.needs_you).toBe(
      "Waiting on a person: a question, an Accept, an install, a stalled session, an ask, or a park nothing will wake. Each card shows who",
    );
  });
});

/**
 * The words that stand for each wait kind in the hint of every column its
 * card can sit in: its `column`, and its `columnWhenWidening` and
 * `columnWhenOwn` where it has one (AFK-11235). A retired kind no Do parks on
 * any more is passed over. A kind added to `WAIT_KINDS` fails tsc here until
 * it is listed, and one given a new column fails below until that column's
 * hint names it.
 */
const STANDS_FOR: Record<TodoWaitKind, Partial<Record<ActivityColumn, string>> | "retired"> = {
  todo: { blocked: "another todo" },
  needs: { blocked: "another todo" },
  session: { blocked: "a peer" },
  origin: { blocked: "a peer" },
  role: { blocked: "a role" },
  guardrail: { blocked: "a role", needs_you: "an Accept" },
  verdicts: "retired",
  room: { blocked: "room in the cell for a copy" },
  copy: { blocked: "a copy in the sandbox" },
  delivery: { blocked: "the outside world", proving: "a tier carrying the commit" },
  check: { blocked: "the outside world" },
  written: { blocked: "the outside world" },
  occurrence: { blocked: "the outside world" },
  colima_restart: "retired",
  health: { proving: "a tier carrying the commit" },
  sitting: { needs_you: "a question" },
  card: { needs_you: "a question" },
  install: { needs_you: "an install" },
  accepted: { needs_you: "an Accept" },
  verify: { verifying: "The Verify is reviewing" },
  landing: { landing: "The landing is queued" },
};

describe("each column's hint (AFK-11235)", () => {
  it("lists every wait kind, and passes over exactly the retired ones", () => {
    expect(Object.keys(STANDS_FOR).sort()).toEqual([...TODO_WAIT_KINDS].sort());
    for (const kind of TODO_WAIT_KINDS) expect([kind, STANDS_FOR[kind] === "retired"]).toEqual([kind, !!WAIT_KINDS[kind].retired]);
  });

  it("names each kind in the hint of every column its card can sit in", () => {
    for (const kind of TODO_WAIT_KINDS) {
      const words = STANDS_FOR[kind];
      if (words === "retired") continue;
      const { column, columnWhenWidening, columnWhenOwn } = WAIT_KINDS[kind];
      const columns = [...new Set([column, columnWhenWidening, columnWhenOwn].filter((c): c is ActivityColumn => !!c))].sort();
      expect([kind, Object.keys(words).sort()]).toEqual([kind, columns]);
      for (const c of columns) expect([kind, ACTIVITY_COLUMN_HINT[c]]).toEqual([kind, expect.stringContaining(words[c]!)]);
    }
  });

  it("has the line an empty Blocked column shows name every kind its hint does", () => {
    for (const kind of TODO_WAIT_KINDS) {
      const words = STANDS_FOR[kind];
      if (words === "retired" || !words.blocked) continue;
      expect([kind, ACTIVITY_COLUMN_EMPTY.blocked]).toEqual([kind, expect.stringContaining(words.blocked)]);
    }
  });
});
