import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { countStatements } from "./connection";
import { BY_HUMAN, BY_PLATFORM, byPerson, bySession, type TodoHistoryEntry } from "../domain/todos";
import { TEST_DB } from "./test-store";
import { TRACKED_TODO_COLUMNS } from "./todo-history";

/**
 * A todo's history (AFK-3142): every change to a tracked field, by the
 * triggers on its rows, each entry naming who made it.
 */
async function board() {
  const connection = openConnection(TEST_DB);
  const store = storeOver(connection);
  const product = await store.createProduct("Widget");
  const todo = async (title: string, body = "") => await store.createTodo(product.id, title, BY_HUMAN, body);
  /** Oldest first, as a reader of the whole log wants it. */
  const history = async (id: string): Promise<TodoHistoryEntry[]> =>
    (await store.todoHistoryPage(id, 1, 1000)).entries.reverse();
  const fields = async (id: string) => (await history(id)).map((e) => e.field);
  return { connection, db: connection.db, store, product, todo, history, fields };
}

const ADA = { id: "person:ada", name: "Ada" };

describe("a todo's history", () => {
  it("begins with what a session filed it with, its follow-up writes folded in", async () => {
    const { store, product, todo, history } = await board();
    const need = await todo("the need");
    const epic = await store.createEpic({ productId: product.id, title: "An epic", creatorSessionId: "s-explore" });
    const by = bySession("s-explore");
    const filed = await store.inFiling(async () => {
      const t = await store.createTodo(product.id, "Filed", { creator: "agent", sessionId: "s-explore" }, "Its body", "2099-01-02");
      await store.setTodoNeeds(by, t.id, [need.id]);
      await store.setTodoEpic(by, t.id, epic.id);
      await store.setTodoIncident(by, t.id, "stg is down");
      return t;
    });
    // A write after the filing's transaction is an entry of its own.
    await store.setMilestone(by, filed.id, true);
    const [first, ...rest] = await history(filed.id);
    expect(first.field).toBe("filed");
    expect(first.by).toEqual({ kind: "session", sessionId: "s-explore" });
    expect(first.after).toMatchObject({
      title: "Filed", body: "Its body", surfaces_on: "2099-01-02", needs: [need.id], epic_id: epic.id, incident: "stg is down",
    });
    expect(rest.map((e) => e.field)).toEqual(["milestone_at"]);
    expect(rest[0].by).toEqual({ kind: "session", sessionId: "s-explore" });
  });

  it("gives the title and body a filing holds, whatever has changed since, and none where there is no filing (AFK-9597)", async () => {
    const { store, product, db } = await board();
    const filed = await store.inFiling(async () => await store.createTodo(product.id, "As filed", { creator: "agent", sessionId: "s-explore" }, "Body as filed"));
    await store.updateTodo(bySession("s-do"), filed.id, { title: "Renamed", body: "Body now" });
    expect(await store.filedTextOf(filed.id)).toEqual({ title: "As filed", body: "Body as filed" });
    const bare = await store.createTodo(product.id, "Unfiled", BY_HUMAN, "x");
    await db.prepare("DELETE FROM todo_history WHERE todo_id = ?").run(bare.id);
    expect(await store.filedTextOf(bare.id)).toBeNull();
  });

  it("gives the text as one session last wrote it, its own edits after the filing included, and none where it wrote nothing (AFK-10918)", async () => {
    const { store, product } = await board();
    const t = await store.inFiling(async () => await store.createTodo(product.id, "Filed", { creator: "agent", sessionId: "s-explore" }, "one"));
    await store.updateTodo(bySession("s-do"), t.id, { body: "one\ntwo" });
    expect(await store.todoTextAsWrittenBy(t.id, "s-explore")).toEqual({ title: "Filed", body: "one", acceptance: null });
    await store.setTodoAcceptance(bySession("s-explore"), t.id, "1. It works.");
    await store.appendTodoBody(BY_PLATFORM, t.id, "a dated line.");
    // Its own last write saw the Do's line, and not the platform's after it.
    expect(await store.todoTextAsWrittenBy(t.id, "s-explore")).toEqual({ title: "Filed", body: "one\ntwo", acceptance: "1. It works." });
    expect(await store.todoTextAsWrittenBy(t.id, "s-nobody")).toBeNull();
  });

  it("keeps each text change whole, by whoever made it", async () => {
    const { store, todo, history } = await board();
    const t = await todo("Title", "one");
    await store.updateTodo(bySession("s-do"), t.id, { body: "one\ntwo" });
    await store.appendTodoBody(BY_PLATFORM, t.id, "2 Nov: a dated line.");
    await store.setTodoAcceptance(bySession("s-pm"), t.id, "1. It works.");
    const [, edit, append, done] = await history(t.id);
    expect(edit).toMatchObject({ field: "body", before: "one", after: "one\ntwo", by: { kind: "session", sessionId: "s-do" } });
    expect(append).toMatchObject({ field: "body", before: "one\ntwo", after: "one\ntwo\n\n2 Nov: a dated line.", by: { kind: "platform" } });
    expect(done).toMatchObject({ field: "acceptance", before: null, after: "1. It works.", by: { kind: "session", sessionId: "s-pm" } });
    // The text as it stood at the edit, before the line was appended.
    expect(await store.todoTextAt(t.id, edit.id)).toEqual({ title: "Title", body: "one\ntwo", acceptance: null });
    expect(await store.todoTextAt(t.id, 999_999)).toBeNull();
  });

  it("gives the done-when as it stood at the newest close, whatever was written after, and none before a close (AFK-11905)", async () => {
    const { store, todo } = await board();
    const t = await todo("Replayed");
    await store.setTodoAcceptance(bySession("s-pm"), t.id, "1. First.");
    expect(await store.acceptanceAtClose(t.id)).toBeNull();
    await store.setTodoState(byPerson(ADA), t.id, "closed", "done", "user", ADA);
    await store.setTodoAcceptance(bySession("s-pm"), t.id, "1. Written after the close.");
    expect(await store.acceptanceAtClose(t.id)).toEqual({ acceptance: "1. First." });
    await store.setTodoState(byPerson(ADA), t.id, "open", "done", null, ADA);
    await store.setTodoAcceptance(bySession("s-pm"), t.id, "1. Second.");
    await store.setTodoState(byPerson(ADA), t.id, "closed", "done", "user", ADA);
    await store.setTodoAcceptance(bySession("s-pm"), t.id, "");
    expect(await store.acceptanceAtClose(t.id)).toEqual({ acceptance: "1. Second." });
  });

  it("reads a close, a reopen and a second close by a person, and the day a start cleared", async () => {
    const { store, todo, history } = await board();
    const t = await todo("Soaks");
    await store.setTodoSurfacesOn(byPerson(ADA), t.id, "2099-03-04");
    await store.setTodoOnActivity(byPerson(ADA), t.id, true);
    await store.setTodoState(byPerson(ADA), t.id, "closed", "done", "user", ADA);
    await store.setTodoState(byPerson(ADA), t.id, "open", "done", null, ADA);
    await store.setTodoState(byPerson(ADA), t.id, "closed", "wont_do", "user", ADA);
    const log = (await history(t.id)).slice(1);
    // A person's reopen stops it, and the close after lifts that stop (AFK-5677).
    expect(log.map((e) => e.field)).toEqual(["surfaces_on", "surfaces_on", "state", "state", "stopped_at", "state", "stopped_at"]);
    expect(log[1]).toMatchObject({ before: "2099-03-04", after: null });
    expect(log.filter((e) => e.field === "state").map((e) => (e.after as { outcome: string | null }).outcome)).toEqual(["done", null, "wont_do"]);
    for (const e of log) expect(e.by).toEqual({ kind: "person", id: ADA.id, name: ADA.name });
  });

  it("keeps a need added and a need cut, an epic, an incident set and cleared, and an owner", async () => {
    const { store, product, todo, history } = await board();
    const [t, need] = [await todo("t"), await todo("need")];
    const epic = await store.createEpic({ productId: product.id, title: "E", creatorSessionId: null });
    await store.addTodoNeed(bySession("s-a"), t.id, need.id);
    await store.removeTodoNeed(byPerson(ADA), t.id, need.id);
    await store.setTodoEpic(BY_PLATFORM, t.id, epic.id);
    await store.setTodoIncident(bySession("s-b"), t.id, "prd 502s");
    await store.setTodoIncident(bySession("s-b"), t.id, null);
    await store.setTodoOwner(byPerson(ADA), t.id, ADA);
    const log = (await history(t.id)).slice(1);
    expect(log.map((e) => [e.field, e.before, e.after])).toEqual([
      ["needs", null, { needs: need.id }],
      ["needs", { needs: need.id }, null],
      ["epic_id", null, epic.id],
      ["incident", null, "prd 502s"],
      ["incident", "prd 502s", null],
      ["owner", null, ADA],
    ]);
    expect(log[0].by).toEqual({ kind: "session", sessionId: "s-a" });
    expect(log[1].by).toEqual({ kind: "person", id: ADA.id, name: ADA.name });
  });

  it("keeps each stop and each lift, by whoever acted, the stop's person in its value (AFK-5677)", async () => {
    const { store, todo, history } = await board();
    const t = await todo("Stopped");
    // A person takes it off Activity, then starts it again.
    await store.setTodoOnActivity(byPerson(ADA), t.id, true);
    await store.setTodoOnActivity(byPerson(ADA), t.id, false, ADA);
    await store.setTodoOnActivity(byPerson(ADA), t.id, true);
    // A Do told by Ada to stop, then a lift by Ada, a person's reopen and a close.
    await store.setTodoOnActivity(bySession("s-do"), t.id, false, ADA);
    expect(await store.liftTodoStop(byPerson(ADA), t.id)).toBe(true);
    await store.setTodoState(byPerson(ADA), t.id, "closed", "done", "user", ADA);
    await store.setTodoState(byPerson(ADA), t.id, "open", "done", null, ADA);
    await store.setTodoState(BY_PLATFORM, t.id, "closed", "done", null, null);
    const stops = (await history(t.id)).filter((e) => e.field === "stopped_at");
    const at = (v: unknown) => (v as { at: string }).at;
    const person = (v: unknown) => (v as { person: unknown }).person;
    expect(stops.map((e) => [e.before === null ? "none" : "stop", e.after === null ? "none" : "stop", e.by])).toEqual([
      ["none", "stop", { kind: "person", id: ADA.id, name: ADA.name }],
      ["stop", "none", { kind: "person", id: ADA.id, name: ADA.name }],
      ["none", "stop", { kind: "session", sessionId: "s-do" }],
      ["stop", "none", { kind: "person", id: ADA.id, name: ADA.name }],
      ["none", "stop", { kind: "person", id: ADA.id, name: ADA.name }],
      ["stop", "none", { kind: "platform" }],
    ]);
    for (const e of stops) {
      for (const v of [e.before, e.after]) if (v !== null) expect(person(v)).toEqual(ADA);
    }
    // A lift's before is the stop it lifts.
    expect(at(stops[1].before)).toBe(at(stops[0].after));
    expect(at(stops[3].before)).toBe(at(stops[2].after));
  });

  it("keeps a stop naming nobody where nobody was recorded, and a stop stamped again", async () => {
    const { store, todo, history } = await board();
    const t = await todo("t");
    await store.setTodoOnActivity(null, t.id, false, null);
    // A stamp at the millisecond's grain: the second stop is a later one.
    await new Promise((r) => setTimeout(r, 5));
    await store.setTodoOnActivity(BY_PLATFORM, t.id, false, null);
    const [first, again] = (await history(t.id)).filter((e) => e.field === "stopped_at");
    expect(first).toMatchObject({ before: null, after: { person: null }, by: null });
    expect(again).toMatchObject({ before: first.after, after: { person: null }, by: { kind: "platform" } });
  });

  it("logs one entry for each todo moved, and none for those a renumbering shifted", async () => {
    const { store, product, todo, fields, history } = await board();
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    for (const t of [a, b, c]) await store.setUpkeepPosition(BY_PLATFORM, t.id, "end");
    await store.setUpkeepOrder(bySession("s-lead"), product.id, [c.id]);
    expect(await fields(c.id)).toEqual(["filed", "order", "order"]);
    expect(await fields(a.id)).toEqual(["filed", "order"]);
    expect(await fields(b.id)).toEqual(["filed", "order"]);
    const moved = (await history(c.id)).at(-1)!;
    expect(moved).toMatchObject({ after: { order: "upkeep", position: 1, before: a.id }, by: { kind: "session", sessionId: "s-lead" } });
    // A todo's own Roadmap row: placed, iced, and taken out.
    await store.placeRow(byPerson(ADA), product.id, `todo:${a.id}`, "end");
    await store.setRowIced(byPerson(ADA), product.id, `todo:${a.id}`, true);
    await store.unplaceRow(byPerson(ADA), product.id, `todo:${a.id}`);
    const rows = (await history(a.id)).slice(2);
    expect(rows.map((e) => (e.after as { position: number | null; iced_at: string | null }).position)).toEqual([1, 1, null]);
    expect(rows.every((e) => e.field === "order" && e.by?.kind === "person")).toBe(true);
  });

  it("writes nothing for a write that changes no tracked field", async () => {
    const { db, store, todo, fields } = await board();
    const t = await todo("t");
    await db.prepare("UPDATE todos SET on_activity_at = statement_timestamp(), readiness_checked_at = statement_timestamp() WHERE id = ?").run(t.id);
    // A field set to what it already was, as a close sets an unset schedule.
    await db.prepare("UPDATE todos SET surfaces_on = NULL, iced_at = NULL WHERE id = ?").run(t.id);
    await store.updateTodo(bySession("s"), t.id, { body: "" });
    expect(await fields(t.id)).toEqual(["filed"]);
  });

  it("passes a write the release before makes, naming nobody, and never trusts another statement's setting", async () => {
    const { db, store, todo, history } = await board();
    const t = await todo("t");
    await db.prepare("UPDATE todos SET title = 'by the release before' WHERE id = ?").run(t.id);
    await db.transaction(async () => {
      await store.updateTodo(bySession("s-first"), t.id, { title: "named" });
      // A later statement in the same transaction, naming nobody.
      await db.prepare("UPDATE todos SET title = 'after it' WHERE id = ?").run(t.id);
    })();
    expect((await history(t.id)).slice(1).map((e) => [e.after, e.by])).toEqual([
      ["by the release before", null],
      ["named", { kind: "session", sessionId: "s-first" }],
      ["after it", null],
    ]);
  });

  it("pages newest first, one statement a page however long the history", async () => {
    const { store, todo } = await board();
    const t = await todo("t");
    for (let i = 0; i < 45; i++) await store.updateTodo(BY_PLATFORM, t.id, { body: `v${i}` });
    const first = await store.todoHistoryPage(t.id, 1, 20);
    expect(first.more).toBe(true);
    expect(first.entries[0].after).toBe("v44");
    const last = await store.todoHistoryPage(t.id, 3, 20);
    expect(last.more).toBe(false);
    expect(last.entries.map((e) => e.field).at(-1)).toBe("filed");
    for (const page of [1, 2, 3]) expect((await countStatements(() => store.todoHistoryPage(t.id, page, 20))).count).toBe(1);
  });

  it("covers every tracked field: the triggers fire on each one, on todos, todo_needs and roadmap_rows", async () => {
    const { db } = await board();
    const rows = (await db
      .prepare(
        `SELECT c.relname AS rel, pg_get_triggerdef(t.oid) AS def FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE NOT t.tgisinternal AND t.tgname LIKE '%history%'`,
      )
      .all()) as { rel: string; def: string }[];
    const on = (rel: string) => rows.filter((r) => r.rel === rel).map((r) => r.def).join("\n");
    expect(on("todos")).toMatch(/AFTER INSERT ON \S*todos/);
    for (const f of TRACKED_TODO_COLUMNS) expect(on("todos"), f).toContain(`old.${f} IS DISTINCT FROM new.${f}`);
    // And no other: the writers' guard reads the same list (AFK-7519).
    const watched = new Set([...on("todos").matchAll(/old\.(\w+) IS DISTINCT FROM new\./g)].map((m) => m[1]));
    expect([...watched].sort()).toEqual([...TRACKED_TODO_COLUMNS].sort());
    expect(on("todo_needs")).toMatch(/AFTER INSERT OR DELETE/);
    for (const kind of ["INSERT", "UPDATE", "DELETE"]) expect(on("roadmap_rows")).toMatch(new RegExp(`AFTER ${kind} ON`));
  });
});
