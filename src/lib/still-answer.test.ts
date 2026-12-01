import { describe, expect, it } from "vitest";
import { listDecisions } from "./store/bound/audit";
import { createProduct, setProductRole } from "./store/bound/products";
import { answerOf, endStill, nameStill, startTakingStill, stillsWaiting } from "./store/bound/stills";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { stillSettled } from "./inbox/looks";
import { acceptStillAsPerson, redirectStillAsPerson, type StillWorld } from "./still-answer";
import { readStillPane } from "./stills-read";
import type { StillRedirectSaid } from "./wakes";

/**
 * A person's answers to a todo's still (AFK-1866): Accept records the still
 * and the commit it was taken at, and Redirect carries the words to the
 * product manager where it is on, and otherwise starts an exploration. Either
 * takes the still out of Needs you, once.
 */

const SHA = "b".repeat(40);

async function taken(opts: { take?: boolean } = {}) {
  const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
  const todo = await createTodo(product.id, "The grid's place reads whole", BY_HUMAN);
  const still = await nameStill({ productId: product.id, todoId: todo.id, todoRef: todo.ref, repoName: "app", line: "a paused till with Table 3's bill open", check: "e2e", test: { file: "e2e/grid.spec.ts", name: "paused" }, attachment: "still", sessionId: null });
  if (opts.take !== false) {
    await startTakingStill(still.id, "landing-1", SHA);
    await endStill(still.id, { state: "taken", file: `${still.id}.png`, mediaType: "image/png" });
  }
  return { product, todo, still };
}

function scripted() {
  const told: StillRedirectSaid[] = [];
  const started: { said: StillRedirectSaid; title: string }[] = [];
  const world: StillWorld = {
    tellManager: async (_productId, _key, said) => {
      told.push(said);
      return "wake";
    },
    startExploration: async (_productId, said, title) => {
      started.push({ said, title });
      return "exploration-1";
    },
  };
  return { told, started, world };
}

const laurence = { by: { id: "p-1", name: "Laurence" }, as: "person:p-1" };

describe("Accept on a still", () => {
  it("records the commit it was taken at, takes it out of Needs you, refuses a second press, and is in Audit", async () => {
    const { product, todo, still } = await taken();
    expect(await stillsWaiting([product.id])).toHaveLength(1);
    expect(await acceptStillAsPerson(product.id, still.id, laurence)).toEqual({ ok: true, ref: todo.ref });
    expect(await answerOf(still.id)).toMatchObject({ how: "accepted", version: SHA, personId: "p-1" });
    expect(await stillsWaiting([product.id])).toEqual([]);
    expect(await acceptStillAsPerson(product.id, still.id, laurence)).toMatchObject({ ok: false, status: 409 });
    expect((await listDecisions({ productId: product.id })).map((d) => [d.kind, d.on, d.what])).toContainEqual(["still", todo.ref, `accepted ${todo.ref}'s still, as taken at bbbbbbb`]);
  });

  it("refuses a still that isn't taken, or another product's", async () => {
    const { product, still } = await taken({ take: false });
    expect(await acceptStillAsPerson(product.id, still.id, laurence)).toMatchObject({ ok: false, status: 409 });
    const other = await taken();
    expect(await acceptStillAsPerson(product.id, other.still.id, laurence)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("Redirect on a still", () => {
  it("starts an exploration where the product manager is off, quoting the person, once", async () => {
    const { product, todo, still } = await taken();
    const s = scripted();
    const res = await redirectStillAsPerson(product.id, still.id, { words: " The bill hides the grid. " }, laurence, s.world);
    expect(res).toEqual({ ok: true, ref: todo.ref, sentTo: "exploration", sessionId: "exploration-1" });
    expect(s.started).toEqual([{ title: `${todo.ref}'s still redirected`, said: expect.objectContaining({ todoRef: todo.ref, words: "The bill hides the grid.", by: "Laurence", sha: SHA, line: "a paused till with Table 3's bill open" }) }]);
    expect(await answerOf(still.id)).toMatchObject({ how: "redirected", words: "The bill hides the grid.", sentTo: "exploration", sessionId: "exploration-1" });
    expect(await redirectStillAsPerson(product.id, still.id, { words: "Again" }, laurence, s.world)).toMatchObject({ ok: false, status: 409 });
    expect(s.started).toHaveLength(1);
    const pane = (await readStillPane(product.id, still.id))!;
    expect(pane).toMatchObject({ todoRef: todo.ref, todoTitle: "The grid's place reads whole", sha: SHA, image: `/api/products/${product.id}/stills/${still.id}/image`, redirectTo: "exploration" });
    expect(pane.answered).toMatchObject({ how: "redirected", words: "The bill hides the grid.", sentTo: "exploration" });
  });

  it("tells the product manager where it is on", async () => {
    const { product, still } = await taken();
    await setProductRole(product.id, "product_manager", true);
    const s = scripted();
    expect(await redirectStillAsPerson(product.id, still.id, { words: "Wider, please." }, laurence, s.world)).toMatchObject({ ok: true, sentTo: "product_manager" });
    expect(s.told.map((t) => t.words)).toEqual(["Wider, please."]);
    expect(s.started).toEqual([]);
  });

  it("refuses no words before it reaches anyone, and lets a failed start be pressed again", async () => {
    const { product, still } = await taken();
    const s = scripted();
    expect(await redirectStillAsPerson(product.id, still.id, { words: "  " }, laurence, s.world)).toMatchObject({ ok: false, status: 400 });
    const failing: StillWorld = { ...s.world, startExploration: async () => Promise.reject(new Error("no room")) };
    expect(await redirectStillAsPerson(product.id, still.id, { words: "No." }, laurence, failing)).toMatchObject({ ok: false, status: 409, error: "the exploration didn't start: no room" });
    expect(await answerOf(still.id)).toBeNull();
  });
});

describe("A still in Needs you", () => {
  it("leaves once its todo closes as won't do, and stays while its todo closed done, until answered (AFK-11229)", async () => {
    const dropped = await taken();
    const done = await taken();
    await setTodoState(BY_PLATFORM, dropped.todo.id, "closed", "wont_do");
    await setTodoState(BY_PLATFORM, done.todo.id, "closed", "done");
    expect(await stillsWaiting([dropped.product.id, done.product.id])).toEqual([expect.objectContaining({ id: done.still.id, todoRef: done.todo.ref })]);
    await setTodoState(BY_PLATFORM, dropped.todo.id, "open");
    expect((await stillsWaiting([dropped.product.id])).map((w) => w.id)).toEqual([dropped.still.id]);
  });
});

describe("History of a still", () => {
  it("says how it was settled", () => {
    const by = { id: "p-1", name: "Laurence" };
    expect(stillSettled({ how: "accepted", version: SHA, words: null, sentTo: null, at: "2026-10-29T12:00:00.000Z", by })).toEqual({ how: "Accepted", by, at: "2026-10-29T12:00:00.000Z", then: ", as taken at bbbbbbb" });
    expect(stillSettled({ how: "redirected", version: null, words: "Wider.", sentTo: "exploration", at: "2026-10-29T12:00:00.000Z", by: null })).toEqual({ how: "Redirected", at: "2026-10-29T12:00:00.000Z", then: ": Wider., which started an exploration" });
    expect(stillSettled(null)).toEqual({ how: "No longer needs you", at: null, then: "" });
  });
});
