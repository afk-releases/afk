import { bySession } from "../domain/todos";
import { describe, expect, it, vi } from "vitest";
import { openConnection, openStore, storeOver } from "./index";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";

/**
 * Needs edges (AFK-170, ADR 0019). The store holds the edge and refuses the
 * three that could never mean anything; whether an edge is met is read off the
 * todo it names, so none of this asserts on "met" — `needs.test.ts` does.
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("Widget");
  const sibling = await store.createProduct("Gadget");
  const todo = async (title: string, productId = product.id) =>
    await store.createTodo(productId, title, BY_HUMAN);
  return { store, todo, sibling };
}

const refs = (todos: { ref: string }[]) => todos.map((t) => t.ref);

describe("needs edges", () => {
  it("reads an edge from both ends, oldest edge first", async () => {
    const { store, todo } = await board();
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await store.addTodoNeed(BY_PLATFORM, a.id, b.ref);
    await store.addTodoNeed(BY_PLATFORM, a.id, c.ref);
    expect(refs((await store.needsOf(a.id)).needs)).toEqual([b.ref, c.ref]);
    expect(refs((await store.needsOf(b.ref)).neededBy)).toEqual([a.ref]);
    expect((await store.needsOf(c.id)).needs).toEqual([]);
  });

  it("crosses products, because refs are global", async () => {
    const { store, todo, sibling } = await board();
    const mine = await todo("mine");
    const theirs = await todo("theirs", sibling.id);
    await store.addTodoNeed(BY_PLATFORM, mine.ref, theirs.ref);
    expect(refs((await store.needsOf(mine.id)).needs)).toEqual([theirs.ref]);
  });

  it("refuses a todo needing itself, an unknown ref, and a loop however long", async () => {
    const { store, todo } = await board();
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await expect(async () => await store.addTodoNeed(BY_PLATFORM, a.id, a.ref)).rejects.toThrow(/cannot need itself/);
    await expect(async () => await store.addTodoNeed(BY_PLATFORM, a.id, "NOPE-9999")).rejects.toThrow(/no todo NOPE-9999/);
    await store.addTodoNeed(BY_PLATFORM, a.id, b.ref);
    await store.addTodoNeed(BY_PLATFORM, b.id, c.ref);
    await expect(async () => await store.addTodoNeed(BY_PLATFORM, c.id, b.ref)).rejects.toThrow(/already needs .* loop/);
    await expect(async () => await store.addTodoNeed(BY_PLATFORM, c.id, a.ref)).rejects.toThrow(/loop/);
    expect((await store.needsOf(c.id)).needs).toEqual([]);
  });

  it("replaces the whole set, and a refusal anywhere in it leaves the old set standing", async () => {
    const { store, todo } = await board();
    const [a, b, c, d] = [await todo("a"), await todo("b"), await todo("c"), await todo("d")];
    await store.setTodoNeeds(BY_PLATFORM, a.id, [b.ref, c.ref]);
    await expect(async () => await store.setTodoNeeds(BY_PLATFORM, a.id, [d.ref, "NOPE-9999"])).rejects.toThrow(/no todo/);
    expect(refs((await store.needsOf(a.id)).needs)).toEqual([b.ref, c.ref]);
    // A kept edge keeps its place: c stays behind b, d joins at the end.
    await store.setTodoNeeds(BY_PLATFORM, a.id, [d.ref, c.ref, b.ref]);
    expect(refs((await store.needsOf(a.id)).needs)).toEqual([b.ref, c.ref, d.ref]);
    await store.setTodoNeeds(BY_PLATFORM, a.id, []);
    expect((await store.needsOf(a.id)).needs).toEqual([]);
  });

  it("keeps an edge through the needed todo closing, whichever way it closes", async () => {
    const { store, todo } = await board();
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await store.setTodoNeeds(BY_PLATFORM, a.id, [b.ref, c.ref]);
    await store.setTodoState(BY_PLATFORM, b.id, "closed", "done");
    await store.setTodoState(BY_PLATFORM, c.id, "closed", "wont_do");
    const needs = (await store.needsOf(a.id)).needs;
    expect(needs.map((n) => [n.ref, n.state, n.outcome])).toEqual([
      [b.ref, "closed", "done"],
      [c.ref, "closed", "wont_do"],
    ]);
  });

  it("cuts one edge, and says whether there was one", async () => {
    const { store, todo } = await board();
    const [a, b] = [await todo("a"), await todo("b")];
    await store.addTodoNeed(BY_PLATFORM, a.id, b.ref);
    expect(await store.removeTodoNeed(BY_PLATFORM, a.ref, b.ref)).toBe(true);
    expect(await store.removeTodoNeed(BY_PLATFORM, a.ref, b.ref)).toBe(false);
    expect((await store.needsOf(b.id)).neededBy).toEqual([]);
  });

  it("maps a board in one read, leaving out the todos with no edge", async () => {
    const { store, todo } = await board();
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await store.addTodoNeed(BY_PLATFORM, a.id, b.ref);
    const map = await store.needsForTodos([a.id, b.id, c.id]);
    expect(refs(map.get(a.id)!.needs)).toEqual([b.ref]);
    expect(refs(map.get(b.id)!.neededBy)).toEqual([a.ref]);
    expect(map.has(c.id)).toBe(false);
  });

  it("walks down from each start, nearest first, each once, across products and through open todos only", async () => {
    const { store, todo, sibling } = await board();
    const [root, a, b, c, d, gone, past] = [
      await todo("root"),
      await todo("a"),
      await todo("b"),
      await todo("c", sibling.id),
      await todo("d"),
      await todo("gone"),
      await todo("past"),
    ];
    // root ← a ← c ← d, root ← b ← c (c reached twice), root ← gone ← past.
    await store.addTodoNeed(BY_PLATFORM, a.id, root.ref);
    await store.addTodoNeed(BY_PLATFORM, b.id, root.ref);
    await store.addTodoNeed(BY_PLATFORM, c.id, a.ref);
    await store.addTodoNeed(BY_PLATFORM, c.id, b.ref);
    await store.addTodoNeed(BY_PLATFORM, d.id, c.ref);
    await store.addTodoNeed(BY_PLATFORM, gone.id, root.ref);
    await store.addTodoNeed(BY_PLATFORM, past.id, gone.ref);
    await store.setTodoState(BY_PLATFORM, gone.id, "closed", "done");
    const map = await store.dependentsClosure([root.id, c.id, d.id]);
    expect(refs(map.get(root.id)!)).toEqual([a.ref, b.ref, c.ref, d.ref]);
    expect(refs(map.get(c.id)!)).toEqual([d.ref]);
    expect(map.has(d.id)).toBe(false);
  });
});

/**
 * Who added each need, and when (AFK-2904): written once when the edge is
 * made, by every path that makes one, and never again — not by a whole-set
 * write that keeps the edge, nor by a Do's park that re-dates it.
 */
describe("who added each need", () => {
  async function adders() {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct("Adders");
    const todo = async (title: string) => await store.createTodo(product.id, title, BY_HUMAN);
    const edges = async (todoId: string) =>
      (await conn.db
        .prepare(
          `SELECT t.title AS need, n.added_by_session_id AS "session", n.added_by_person_id AS "personId",
                  n.added_by_person_name AS "personName", n.added_at::text AS "addedAt", n.created_at::text AS "createdAt"
             FROM todo_needs n JOIN todos t ON t.id = n.needs_todo_id
            WHERE n.todo_id = ? ORDER BY n.rowid`,
        )
        .all(todoId)) as { need: string; session: string | null; personId: string | null; personName: string | null; addedAt: string; createdAt: string }[];
    const backdate = async (todoId: string) =>
      await conn.db
        .prepare("UPDATE todo_needs SET added_at = added_at - interval '1 day', created_at = created_at - interval '1 day' WHERE todo_id = ?")
        .run(todoId);
    return { store, product, todo, edges, backdate };
  }
  const who = (rows: { need: string; session: string | null; personId: string | null; personName: string | null }[]) =>
    rows.map((r) => [r.need, r.session, r.personId, r.personName]);

  it("records the session that adds one, and when", async () => {
    const { store, todo, edges } = await adders();
    const [a, b] = [await todo("a"), await todo("b")];
    await store.addTodoNeed(bySession("session-1"), a.id, b.ref, undefined);
    const [edge] = await edges(a.id);
    expect(who([edge])).toEqual([["b", "session-1", null, null]]);
    expect(edge.addedAt).toBe(edge.createdAt);
  });

  it("records no adder where none is given, as a seed's edges have", async () => {
    const { store, todo, edges } = await adders();
    const [a, b] = [await todo("a"), await todo("b")];
    await store.addTodoNeed(BY_PLATFORM, a.id, b.ref);
    expect(who(await edges(a.id))).toEqual([["b", null, null, null]]);
  });

  it("keeps the adder of an edge a whole-set write keeps, and gives only a new one the caller", async () => {
    const { store, todo, edges, backdate } = await adders();
    const [a, b, c, d] = [await todo("a"), await todo("b"), await todo("c"), await todo("d")];
    await store.setTodoNeeds(bySession("first"), a.id, [b.ref, c.ref], undefined);
    await backdate(a.id);
    const before = await edges(a.id);
    await store.setTodoNeeds(bySession("second"), a.id, [c.ref, d.ref], undefined);
    const after = await edges(a.id);
    expect(who(after)).toEqual([
      ["c", "first", null, null],
      ["d", "second", null, null],
    ]);
    expect(after[0].addedAt).toBe(before[1].addedAt);
    expect(after[1].addedAt > after[0].addedAt).toBe(true);
    // Adding again what is already there changes nobody's record.
    await store.addTodoNeed(bySession("third"), a.id, c.ref, undefined);
    expect(who(await edges(a.id))[0]).toEqual(["c", "first", null, null]);
  });

  it("leaves who added an edge and when alone where a Do parks on it, and moves only created_at", async () => {
    const { store, todo, edges, backdate } = await adders();
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await store.addTodoNeed(bySession("exploration"), a.id, b.ref, undefined);
    await backdate(a.id);
    const [before] = await edges(a.id);
    await store.parkTodoNeed(bySession("the-do"), a.id, b.ref, undefined);
    const [after] = await edges(a.id);
    expect(who([after])).toEqual([["b", "exploration", null, null]]);
    expect(after.addedAt).toBe(before.addedAt);
    expect(after.createdAt > before.createdAt).toBe(true);
    // A park on a need not yet standing adds it, as the Do.
    await store.parkTodoNeed(bySession("the-do"), a.id, c.ref, undefined);
    expect(who(await edges(a.id))[1]).toEqual(["c", "the-do", null, null]);
  });

  it("records a hold's filer on the work it holds: a session's filing, or a person's", async () => {
    const { store, product, todo, edges } = await adders();
    const [work, other] = [await todo("work"), await todo("other")];
    const hold = { productId: product.id, body: "", action: null, check: null };
    await store.fileHold({ ...hold, hold: "trust", title: "trust", filedBy: { creator: "agent", sessionId: "ops-manager" }, forTodos: [work.ref] });
    await store.fileHold({ ...hold, hold: "ask", title: "ask", filedBy: { creator: "human", person: { id: "p-1", name: "Pat" } }, forTodos: [other.ref] });
    expect(who(await edges(work.id))).toEqual([["trust", "ops-manager", null, null]]);
    expect(who(await edges(other.id))).toEqual([["ask", null, "p-1", "Pat"]]);
  });

  it("records the session that makes work wait on an open ask", async () => {
    const { store, product, todo, edges } = await adders();
    const work = await todo("work");
    const { hold: ask } = await store.fileHold({
      productId: product.id, hold: "ask", title: "the ask", body: "", action: null, check: null,
      filedBy: { creator: "agent", sessionId: "ops-manager" }, forTodos: [],
    });
    await store.addNeedOnOpenAsk(bySession("ops-manager"), work.id, ask.ref, undefined);
    expect(who(await edges(work.id))).toEqual([["the ask", "ops-manager", null, null]]);
  });
});

/**
 * A needs read takes each end it lacks as a list row (AFK-8908): a closed
 * need's body and criteria grow with history, and no reader of an end takes
 * them, so every orders read moved them for nothing.
 */
describe("the ends a needs read takes", () => {
  it("reads no body or criteria of an end, in needsForTodos, needsClosure, needsSinceStart and dependentsClosure", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct("Ends");
    const todo = async (title: string) => await store.createTodo(product.id, title, BY_HUMAN, "a long body ".repeat(50));
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    await store.addTodoNeed(BY_PLATFORM, a.id, b.ref);
    await store.addTodoNeed(BY_PLATFORM, b.id, c.ref);
    await store.setTodoState(BY_PLATFORM, c.id, "closed", "done");
    const seen: string[] = [];
    const prepare = conn.db.prepare.bind(conn.db);
    const spy = vi.spyOn(conn.db, "prepare").mockImplementation((sql: string) => (seen.push(sql), prepare(sql)));
    try {
      expect(refs((await store.needsForTodos([a.id])).get(a.id)!.needs)).toEqual([b.ref]);
      const closure = await store.needsClosure([a.id]);
      expect([refs(closure.get(a.id)!), refs(closure.get(b.id)!)]).toEqual([[b.ref], [c.ref]]);
      await store.needsSinceStart([a.id]);
      expect(refs((await store.dependentsClosure([c.id])).get(c.id)!)).toEqual([b.ref, a.ref]);
    } finally {
      spy.mockRestore();
    }
    const reads = seen.filter((sql) => /FROM todos\b/.test(sql));
    expect(reads.length).toBeGreaterThan(0);
    for (const sql of reads) {
      expect(sql).not.toMatch(/SELECT \*/);
      expect(sql).not.toMatch(/\bbody\b|\bacceptance\b/);
    }
  });
});
