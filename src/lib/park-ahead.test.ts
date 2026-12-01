import { describe, expect, it } from "vitest";
import { PARKED_AHEAD_DOCS, type ParkedAhead } from "./domain/activity";
import type { DocVersionMeta } from "./domain/documents";
import { docsAhead, noteAheadAtPark, parkedLine, type ExportSet, type ParkReads } from "./park-ahead";
import { aheadOnCard, aheadOnRevive } from "./park-ahead-words";

/*
 * AFK-7028. A Do parked by afk left a branch unlanded and a document
 * describing it, and nothing on its todo said so: the todo's line, the
 * card's sentence and Revive's words now name both.
 */

const AT = new Date("2026-11-11T17:10:00Z");

function version(documentId: string, v: number, kind = "edit", at = "2026-11-11T16:20:00.000Z"): DocVersionMeta {
  return {
    documentId, version: v, kind, title: documentId === "d1" ? "Testing" : `Doc ${documentId}`, description: "", folder: "", added: 1, removed: 0,
    writerSessionId: "s1", personId: null, personName: null, productId: "p", clientId: null, todoId: null, sessionId: null, roleJob: null, record: false, plan: false, at,
  } as DocVersionMeta;
}

/** What a product exports where no repo of it asks for its installation's set, and where one does. */
const PLAIN: ExportSet = { productId: "p", clientId: "c", installation: false };
const INSTALLATION: ExportSet = { ...PLAIN, installation: true };

/** A version of a document attached to the todo, as a replay's record is. */
const onTodo = (documentId: string, v: number, kind = "edit"): DocVersionMeta => ({ ...version(documentId, v, kind), productId: null, todoId: "t1", record: true });

/** A stand-in for the park's reads: a todo whose body it keeps, and what it lists. */
function reads(over: { branches?: ParkedAhead["branches"]; versions?: DocVersionMeta[]; landed?: string | null; set?: ExportSet } = {}) {
  const todo = { id: "t1", ref: "FIX-1", productId: "p", body: "The work." };
  const asked: (string | null)[] = [];
  const r: ParkReads = {
    todo: async (id) => (id === todo.id ? todo : null),
    branchesOffMain: async () => over.branches ?? [],
    lastLanded: async () => over.landed ?? null,
    exportSet: async () => over.set ?? PLAIN,
    versionsSince: async (_id, since) => {
      asked.push(since);
      return over.versions ?? [];
    },
    append: async (_id, text) => {
      todo.body = `${todo.body}\n\n${text}`;
    },
  };
  return { r, todo, asked };
}

const BRANCH = { repo: "app", branch: "s/FIX-1/helper", head: "abc1234def5678" };

describe("what a park leaves ahead of main", () => {
  it("names the waiting branch and the documents on the todo, dated", async () => {
    const w = reads({ branches: [BRANCH], versions: [version("d1", 12)] });
    const ahead = await noteAheadAtPark("t1", AT, w.r);
    expect(ahead).toEqual({ branches: [BRANCH], docs: [{ id: "d1", title: "Testing", version: 12 }], moreDocs: 0 });
    expect(w.todo.body).toBe(
      "The work.\n\n**Parked by afk** 2026-11-11 17:10 UTC, with work ahead of main: this branch waits unlanded on afk's remote: s/FIX-1/helper on app at abc1234. Documents the todo's sessions wrote since the last landing describe that work, not main, until it lands: Testing (v12).",
    );
  });

  it("reads documents only since the todo's newest landing", async () => {
    const w = reads({ landed: "2026-11-10T09:00:00.000Z", branches: [BRANCH] });
    await noteAheadAtPark("t1", AT, w.r);
    expect(w.asked).toEqual(["2026-11-10T09:00:00.000Z"]);
  });

  it("says documents run ahead with no branch to carry them", async () => {
    const w = reads({ versions: [version("d1", 3)] });
    await noteAheadAtPark("t1", AT, w.r);
    expect(w.todo.body).toContain("no branch on afk's remote carries a change for them: Testing (v3).");
  });

  it("appends nothing, and keeps nothing, where a park leaves nothing ahead", async () => {
    const w = reads();
    expect(await noteAheadAtPark("t1", AT, w.r)).toBeNull();
    expect(w.todo.body).toBe("The work.");
  });

  it("appends once for the same state, and again once a document moves on", async () => {
    const w = reads({ branches: [BRANCH], versions: [version("d1", 12)] });
    await noteAheadAtPark("t1", AT, w.r);
    await noteAheadAtPark("t1", new Date("2026-11-12T09:00:00Z"), w.r);
    expect(w.todo.body.match(/Parked by afk/g)).toHaveLength(1);

    const moved = reads({ branches: [BRANCH], versions: [version("d1", 13)] });
    moved.todo.body = w.todo.body;
    await noteAheadAtPark("t1", new Date("2026-11-12T09:00:00Z"), moved.r);
    expect(moved.todo.body.match(/Parked by afk/g)).toHaveLength(2);
  });

  it("keeps each document's newest write, leaves out one deleted since, and counts past the cap", () => {
    expect(docsAhead([version("d1", 4), version("d1", 3), version("d2", 2, "delete"), version("d2", 1, "create")], PLAIN).docs).toEqual([
      { id: "d1", title: "Testing", version: 4 },
    ]);
    const many = Array.from({ length: PARKED_AHEAD_DOCS + 2 }, (_, i) => version(`x${i}`, 1));
    expect(docsAhead(many, PLAIN)).toMatchObject({ moreDocs: 2 });
    expect(docsAhead(many, PLAIN).docs).toHaveLength(PARKED_AHEAD_DOCS);
  });

  it("counts only documents a landing exports (AFK-12716)", () => {
    const versions = [
      onTodo("rec", 9),
      { ...version("sess", 1), productId: null, sessionId: "s1" },
      { ...version("role", 2), roleJob: "ops_manager", title: "Ops policy" },
      { ...version("notes", 2), roleJob: "ops_manager", title: "Ops lessons" },
      { ...version("road", 2), roleJob: "product_manager", title: "Roadmap" },
      { ...version("ops", 5), title: "Ops policy" },
      { ...version("cli", 1), productId: null, clientId: "c" },
      { ...version("other", 1), productId: null, clientId: "c2" },
      { ...version("rcd", 1), record: true },
      version("d1", 4),
    ];
    expect(docsAhead(versions, PLAIN).docs.map((d) => d.id)).toEqual(["d1"]);
    // A repo exporting its installation's set carries LEFT_OUT documents, the roles' policies and the client's tree.
    expect(docsAhead(versions, INSTALLATION).docs.map((d) => d.id)).toEqual(["role", "ops", "cli", "d1"]);
  });

  it("parks nothing for a todo-attached document edited after the last landing", async () => {
    const w = reads({ landed: "2026-11-10T09:00:00.000Z", versions: [onTodo("rec", 7), onTodo("maps", 3, "create")], set: INSTALLATION });
    expect(await noteAheadAtPark("t1", AT, w.r)).toBeNull();
    expect(w.todo.body).toBe("The work.");
  });

  it("parks nothing for a product document whose newest write moved it onto the todo", () => {
    expect(docsAhead([onTodo("d1", 5, "move"), version("d1", 4)], INSTALLATION).docs).toEqual([]);
  });

  it("is said on the card and in what Revive sends", () => {
    const ahead: ParkedAhead = { branches: [BRANCH], docs: [{ id: "d1", title: "Testing", version: 12 }, { id: "d2", title: "E2E", version: 3 }], moreDocs: 1 };
    expect(aheadOnCard(ahead)).toBe(
      "It left work ahead of main: s/FIX-1/helper on app at abc1234 waits unlanded, and Testing (v12), E2E (v3) and 1 more describe that work rather than main until it lands.",
    );
    expect(aheadOnRevive(ahead)).toBe(
      " You left s/FIX-1/helper on app at abc1234 unlanded, and document edits ahead of main (Testing (v12), E2E (v3) and 1 more): land it, or put back what won't land.",
    );
    expect(aheadOnCard({ branches: [], docs: [{ id: "d1", title: "Testing", version: 2 }], moreDocs: 0 })).toBe(
      "It left document edits ahead of main, and no branch on afk's remote carries a change for them: Testing (v2).",
    );
    expect(parkedLine({ branches: [BRANCH], docs: [], moreDocs: 0 }, AT)).toBe(
      "**Parked by afk** 2026-11-11 17:10 UTC, with work ahead of main: this branch waits unlanded on afk's remote: s/FIX-1/helper on app at abc1234.",
    );
  });
});
