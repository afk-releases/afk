import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";

/**
 * The seam that tells the browser something changed (AFK-274, ADR 0032).
 *
 * What is being defended is the coarseness: the connection decides what
 * counts as a write, so no table module has to remember to announce itself,
 * and a read stays silent however many rows it touches. If this ever starts
 * firing on reads, an open page refetches in a loop.
 *
 * Counted by `onChange`, which hears a write this process made as it
 * commits; `onWrite` hears the same write's NOTIFY a round trip later, and
 * `connection.test.ts` holds that half.
 */

function counting() {
  const writes: number[] = [];
  const store = openStore(TEST_DB, { onChange: () => writes.push(writes.length + 1) });
  return { store, count: () => writes.length };
}

describe("a store told to report its writes", () => {
  it("says nothing while it is only being read", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const before = count();
    await store.listProducts();
    await store.getProduct(product.id);
    await store.listClients();
    await store.searchTodos(product.id, "anything");
    await store.listTodosForProduct(product.id);
    expect(count()).toBe(before);
  });

  it("reports an insert", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const before = count();
    await store.createTodo(product.id, "Fix the build", BY_HUMAN);
    expect(count()).toBeGreaterThan(before);
  });

  it("reports an update", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const todo = await store.createTodo(product.id, "Fix the build", BY_HUMAN);
    const before = count();
    await store.updateTodo(BY_PLATFORM, todo.id, { title: "Fix the build, properly" });
    expect(count()).toBeGreaterThan(before);
  });

  it("reports a close, which is the write this whole change is about", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const todo = await store.createTodo(product.id, "Fix the build", BY_HUMAN);
    const before = count();
    await store.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    expect(count()).toBeGreaterThan(before);
  });

  it("says nothing for a session's streamed SDK message, which no nudged view reads (AFK-504)", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const session = await store.createSession("product", product.id, "streaming");
    const before = count();
    await store.appendSessionEvent(session.id, "sdk", { type: "stream_event" });
    await store.appendSessionEvent(session.id, "sdk", { type: "assistant" });
    expect(count()).toBe(before);
  });

  it("still reports every other session event, a status first among them", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const session = await store.createSession("product", product.id, "streaming");
    let before = count();
    await store.appendSessionEvent(session.id, "status", { status: "idle" });
    expect(count()).toBeGreaterThan(before);
    before = count();
    await store.appendSessionEvent(session.id, "permission_request", { toolName: "Bash" });
    expect(count()).toBeGreaterThan(before);
  });

  it("does not report the migrations it ran on the way in", async () => {
    // They run on the driver before the store's statements do, so opening a
    // store never announces the shape it has just built.
    let writes = 0;
    const store = openStore(TEST_DB, { onChange: () => writes++ });
    await store.listProducts();
    expect(writes).toBe(0);
  });
});

describe("a store told nothing", () => {
  it("works exactly as before — the seam is opt-in", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    expect((await store.listProducts()).map((p) => p.name)).toEqual([product.name]);
  });
});

describe("a statement prepared quietly (AFK-503)", () => {
  it("writes without a nudge, while the same write prepared plainly nudges", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const session = await store.createSession("product", product.id, "s");
    const delta = { type: "stream_event", event: { type: "content_block_delta" } };
    const a = await store.appendSessionEvent(session.id, "sdk", delta);
    const b = await store.appendSessionEvent(session.id, "sdk", delta);
    const before = count();
    expect(await store.deleteStreamDeltas([a.seq, b.seq])).toBe(2);
    await store.setSettingQuietly("delta_sweep_cursor", "1");
    expect(count()).toBe(before);
    await store.setSetting("delta_sweep_done", "yes");
    expect(count()).toBeGreaterThan(before);
  });

  it("never deletes an event that is not the SDK's", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const session = await store.createSession("product", product.id, "s");
    const status = await store.appendSessionEvent(session.id, "status", { status: "idle" });
    expect(await store.deleteStreamDeltas([status.seq])).toBe(0);
  });
});

/* AFK-718: writes that scale with streaming rather than with change. */
describe("writes that change nothing a view reads", () => {
  it("says nothing for the runner's bookkeeping, once per outbox entry", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const session = await store.createSession("product", product.id, "s");
    const before = count();
    await store.setSessionRunner(session.id, "hash");
    await store.noteRunnerHello(session.id, 1, 2);
    await store.setRunnerSeq(session.id, 3);
    await store.saveRunnerCall(session.id, "call", "result");
    expect(await store.pruneRunnerCalls()).toBe(0);
    expect(count()).toBe(before);
    expect((await store.runnerOf(session.id))?.seq).toBe(3);
  });

  it("says nothing for a write that changed no rows", async () => {
    const { store, count } = counting();
    const product = await store.createProduct("Widget");
    const before = count();
    await store.setSessionTitle("no-such-session", "x");
    await store.pruneMacJobs(new Date().toISOString());
    expect(count()).toBe(before);
    await store.updateProduct(product.id, { name: "Gadget" });
    expect(count()).toBeGreaterThan(before);
  });
});
