import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./store/index";
import { TEST_DB } from "./store/test-store";
import { BY_HUMAN, bySession } from "./domain/todos";
import { MARK, TodoFilingBackfill, retryInMs, type BackfillMark, type BackfillStore } from "./todo-filing-backfill";

/**
 * The filing backfill (AFK-3143): a todo filed before its history began gets
 * its filing recovered from the `add_todo` call in its filer's transcript.
 * The suite's store runs under the scan guard (ADR 0048), so every read the
 * walk makes of `session_events` is explained, and refused were it a scan.
 */
async function board() {
  const connection = openConnection(TEST_DB);
  const store = storeOver(connection);
  const db = connection.db;
  const product = await store.createProduct("Widget");
  const session = await store.createSession("product", product.id, "An exploration");
  let n = 0;
  const event = async (payload: unknown) => await store.appendSessionEvent(session.id, "sdk", payload);
  const say = async (text: string) => await event({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  /** A tool call and its result, as the CLI writes them. */
  const call = async (name: string, input: Record<string, unknown>, result: string) => {
    const id = `toolu_${++n}`;
    const used = await event({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
    await event({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: result }] }] } });
    return { id, seq: used.seq };
  };
  /** A todo filed as `add_todo` files one, its filing then taken away as though it predated the log. */
  const fileBeforeLog = async (title: string, body = "") => {
    const t = await store.createTodo(product.id, title, { creator: "agent", sessionId: session.id }, body);
    await db.prepare("DELETE FROM todo_history WHERE todo_id = ? AND field = 'filed'").run(t.id);
    return t;
  };
  const filing = async (todoId: string) =>
    (await store.todoHistoryPage(todoId, 1, 1000)).entries.filter((e) => e.field === "filed");
  const run = async (sweep = new TodoFilingBackfill(store as unknown as BackfillStore, () => 0)) => {
    let steps = 0;
    while (await sweep.step()) steps += 1;
    return steps;
  };
  const mark = async () => JSON.parse((await store.getSetting(MARK))!) as BackfillMark;
  return { store, db, product, session, event, say, call, fileBeforeLog, filing, run, mark };
}

describe("the filing backfill (AFK-3143)", () => {
  it("recovers a filing from its add_todo call, exactly as the call gave it, dated at the call and first in the history", async () => {
    const { store, db, session, say, call, fileBeforeLog, filing, run } = await board();
    await say("Filing two.");
    const need = await fileBeforeLog("The need");
    const t = await fileBeforeLog("Soak it", "As filed");
    const input = {
      title: "Soak it", body: "As filed", needs: [need.ref], surfaces_on: "2099-01-02", epic: "WID-9",
      wait: { written: "a week of runs", recheck_on: "2099-01-09" }, incident: "stg is down", milestone: false,
      product_id: "widget", tier: 3,
    };
    const filedNeed = await call("mcp__harness__add_todo", { title: "The need" }, JSON.stringify({ ref: need.ref, id: need.id }));
    const filed = await call("mcp__harness__add_todo", input, JSON.stringify({ ref: t.ref, id: t.id, needs: [need.ref] }));
    // A later read naming it again is no filing.
    await call("mcp__harness__read_todo", { todo_id: t.ref }, JSON.stringify({ ref: t.ref, id: t.id, title: "Soak it" }));
    // Edits after the log began: the backfill replays none, and they still read after the filing.
    await store.updateTodo(bySession(session.id), t.id, { body: "As edited" });
    await store.setTodoAcceptance(bySession(session.id), t.id, "1. It soaked.");
    await run();

    const [entry] = await filing(t.id);
    const { product_id: _p, tier: _t, ...given } = input;
    expect(entry.after).toEqual({ ...given, recovered: { session: session.id, seq: filed.seq, tool_use_id: filed.id } });
    expect(entry.by).toEqual({ kind: "session", sessionId: session.id });
    const { at } = (await db.prepare("SELECT created_at AS at FROM session_events WHERE session_id = ? AND seq = ?").get(session.id, filed.seq)) as { at: string };
    expect(new Date(entry.at).getTime()).toBe(new Date(at).getTime());
    expect((await filing(need.id))[0].after).toEqual({ title: "The need", recovered: { session: session.id, seq: filedNeed.seq, tool_use_id: filedNeed.id } });

    const page = (await store.todoHistoryPage(t.id, 1, 20)).entries;
    expect(page.map((e) => e.field)).toEqual(["acceptance", "body", "filed"]);
    // The text as it stood at the filing: the call's, with no done-when yet.
    expect(await store.todoTextAt(t.id, entry.id)).toEqual({ title: "Soak it", body: "As filed", acceptance: null });
    expect(await store.todoTextAt(t.id, page[1].id)).toEqual({ title: "Soak it", body: "As edited", acceptance: null });
  });

  it("writes nothing where no call matches, and counts each todo by why", async () => {
    const { store, db, product, call, fileBeforeLog, filing, run, mark } = await board();
    const byTool = await fileBeforeLog("Filed by another tool");
    const drafted = await fileBeforeLog("A loose end someone accepted");
    const unfound = await fileBeforeLog("No call for it");
    // An ask's result names its ref alone; a draft's names nothing it became.
    await call("mcp__harness__file_ask", { title: "Filed by another tool" }, JSON.stringify({ ref: byTool.ref, hold: "ask" }));
    await call(
      "mcp__harness__ask_questions",
      { questions: [{ question: "Found this.", loose_end: true, options: [], draft: { title: "A loose end someone accepted" } }] },
      JSON.stringify({ handedOff: [{ question: "Found this." }] }),
    );
    // A filer whose transcript is gone, a person, a part of afk and a filer never recorded.
    const gone = await store.createTodo(product.id, "Its filer's transcript is gone", { creator: "agent", sessionId: "s-gone" });
    const person = await store.createTodo(product.id, "Filed on the board", { ...BY_HUMAN, person: { id: "person:ada", name: "Ada" } });
    const part = await store.createTodo(product.id, "Filed by the lander", { creator: "agent", part: "lander" });
    const unrecorded = await store.createTodo(product.id, "Filed before filers were recorded", { creator: "agent" });
    for (const t of [gone, person, part, unrecorded]) await db.prepare("DELETE FROM todo_history WHERE todo_id = ? AND field = 'filed'").run(t.id);
    await run();

    for (const t of [byTool, drafted, unfound, gone, person, part, unrecorded]) expect(await filing(t.id)).toEqual([]);
    const { counts, done } = await mark();
    expect(counts).toEqual({ recovered: 0, tool: 2, unfound: 1, gone: 1, person: 1, part: 1, unrecorded: 1 });
    expect(done).not.toBeNull();
  });

  it("walks a filer in windows, and once done a second boot writes nothing", async () => {
    const { store, say, call, fileBeforeLog, filing, run, mark } = await board();
    const todos = [];
    for (let i = 0; i < 5; i += 1) {
      await say(`Filing ${i}.`);
      const t = await fileBeforeLog(`Todo ${i}`);
      await call("mcp__harness__add_todo", { title: `Todo ${i}` }, JSON.stringify({ ref: t.ref, id: t.id }));
      todos.push(t);
    }
    // A step reads one event at first, so a call and its result fall in different windows.
    const first = new TodoFilingBackfill(store as unknown as BackfillStore, () => 0);
    first.chunk = 1;
    expect(await run(first)).toBeGreaterThan(2);
    for (const t of todos) expect(await filing(t.id)).toHaveLength(1);
    const before = await mark();
    expect(before.counts.recovered).toBe(5);

    // A filing the log wrote is left alone, and nothing is walked again.
    const later = await store.createTodo(todos[0].productId, "Filed since", { creator: "agent", sessionId: "s-later" });
    const second = new TodoFilingBackfill(store as unknown as BackfillStore, () => 0);
    expect(await run(second)).toBe(0);
    expect(await mark()).toEqual(before);
    expect((await filing(later.id))[0].after).not.toHaveProperty("recovered");
  });

  it("carries on from its mark after a restart mid-walk, counting nothing twice", async () => {
    const { store, db, product, call, fileBeforeLog, run, mark } = await board();
    const t = await fileBeforeLog("First filer's");
    await call("mcp__harness__add_todo", { title: "First filer's" }, JSON.stringify({ ref: t.ref, id: t.id }));
    const other = await store.createSession("product", product.id, "Another");
    const lost = await store.createTodo(product.id, "Second filer's", { creator: "agent", sessionId: other.id });
    await db.prepare("DELETE FROM todo_history WHERE todo_id = ? AND field = 'filed'").run(lost.id);
    await store.appendSessionEvent(other.id, "sdk", { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "no call here" }] } });
    // One boot stops partway; the next carries on.
    const stopped = new TodoFilingBackfill(store as unknown as BackfillStore, () => 0);
    await stopped.step();
    await stopped.step();
    await run();
    const { counts } = await mark();
    expect(counts.recovered).toBe(1);
    expect(counts.unfound).toBe(1);
  });

  it("counts nothing twice where a write throws while a filer is settled, and is tried again", async () => {
    const { store, call, fileBeforeLog, filing, run, mark } = await board();
    // Settled in title order: the one with no call is counted before the write that throws.
    const missing = await fileBeforeLog("A: no call for this one");
    const first = await fileBeforeLog("B: recovered");
    const second = await fileBeforeLog("C: recovered after the throw");
    for (const t of [first, second]) await call("mcp__harness__add_todo", { title: t.title }, JSON.stringify({ ref: t.ref, id: t.id }));
    let writes = 0;
    const flaky = {
      ...(store as unknown as BackfillStore),
      unfiledTodosOf: async (sessionId: string) =>
        (await store.unfiledTodosOf(sessionId)).sort((a, b) => a.title.localeCompare(b.title)),
      recoverFiling: async (...args: Parameters<BackfillStore["recoverFiling"]>) => {
        writes += 1;
        if (writes === 2) throw new Error("the store went away");
        return await store.recoverFiling(...args);
      },
    } as BackfillStore;
    const sweep = new TodoFilingBackfill(flaky, () => 0);
    await expect(run(sweep)).rejects.toThrow("the store went away");
    // The next tick takes the same sweep on.
    await run(sweep);
    expect(await filing(first.id)).toHaveLength(1);
    expect(await filing(second.id)).toHaveLength(1);
    expect(await filing(missing.id)).toEqual([]);
    const { counts } = await mark();
    expect(counts).toMatchObject({ recovered: 2, unfound: 1 });
  });

  it("waits a minute after a failed step, doubling to an hour", () => {
    expect([1, 2, 3, 4, 7, 8, 20].map(retryInMs)).toEqual([60_000, 120_000, 240_000, 480_000, 3_600_000, 3_600_000, 3_600_000]);
  });
});
