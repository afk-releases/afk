import { beforeEach, describe, expect, it, vi } from "vitest";
import { BY_HUMAN } from "../domain/todos";
import { takenFrame } from "../engine-taken";
import { answerDeferredQuestion, deferQuestion, holdQuestion, markDeferredSpent, markDeferredTold } from "../store/bound/deferred-questions";
import { createProduct } from "../store/bound/products";
import { appendSessionEvent, createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { ANSWERS_READ, NOTHING_STORED_WAITS, WAIT_INPUTS } from "./wait-inputs";

/**
 * What `wait_for({ sitting: true })` says of an answer told to the Do and
 * not yet read (AFK-15345), by the store's record of both: `told_to` and
 * `heard_at`.
 */

/** Runs as the read between the two reads of what was told begins, once. */
const between = vi.hoisted(() => ({ run: null as (() => Promise<unknown>) | null }));
vi.mock("../store/bound/deferred-questions", async (actual) => {
  const real = await actual<typeof import("../store/bound/deferred-questions")>();
  return {
    ...real,
    untoldDeferredAnswersFor: async (todoId: string) => {
      const run = between.run;
      between.run = null;
      await run?.();
      return await real.untoldDeferredAnswersFor(todoId);
    },
  };
});
beforeEach(() => {
  between.run = null;
});

let n = 0;
async function aDo() {
  const product = await createProduct(`Waits on an answer ${++n}`);
  const todo = await createTodo(product.id, "Asked", BY_HUMAN);
  const row = await createSession("todo", todo.id, "Do", "do");
  const ask = async (question: string, header?: string) =>
    await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: row.id, question, header, options: [{ label: "Yes" }, { label: "No" }] });
  const sitting = async (sessionId = row.id) =>
    await WAIT_INPUTS.sitting.read(true, { productId: product.id, sessionId, todoId: todo.id, self: todo, recheckOn: undefined, args: {} });
  return { todo, row, ask, sitting };
}

describe("wait_for({ sitting: true }) and an answer not yet read (AFK-15345)", () => {
  it("names the unread answer while another question is open, and waits on that one once it is read", async () => {
    const d = await aDo();
    const a = await d.ask("Ship it?", "Ship");
    await d.ask("And the docs?");
    await answerDeferredQuestion(a.id, ["Yes"], null);
    await markDeferredTold(a.id, d.row.id, "m1");
    const said = await d.sitting().then(() => "", (e: Error) => e.message);
    expect(said).toContain('the user has answered what you stored ("Ship"), and you have not read the answer yet');
    expect(said).toContain("which reaches you once this turn ends, if not before. End your turn now, with no wait. Don't go on with a pick of your own, and don't say nobody answered.");
    expect(said).toContain("If the answer is already above in this conversation, carry on with it.");
    expect(said).toContain("What else you stored still waits on them: once you have read this, wait for it then.");
    await appendSessionEvent(d.row.id, "sdk", takenFrame("m1"));
    expect(await d.sitting()).toEqual({ on: { kind: "card" } });
  });

  it("says nothing of other questions where none is open", async () => {
    const d = await aDo();
    const a = await d.ask("Ship it?");
    await answerDeferredQuestion(a.id, ["Yes"], null);
    await markDeferredTold(a.id, d.row.id, "m1");
    await expect(d.sitting()).rejects.toThrow(/\("Ship it\?"\).*carry on with it\.$/);
  });

  it("names an answer told while it read what is open and untold", async () => {
    const d = await aDo();
    const a = await d.ask("Ship it?");
    await answerDeferredQuestion(a.id, ["Yes"], null);
    between.run = async () => await markDeferredTold(a.id, d.row.id, "m1");
    await expect(d.sitting()).rejects.toThrow(/you have not read the answer yet/);
  });

  it("says an answer was read only to the Do that read it", async () => {
    const d = await aDo();
    const a = await d.ask("Ship it?");
    await answerDeferredQuestion(a.id, ["Yes"], null);
    await markDeferredTold(a.id, d.row.id, "m1");
    await appendSessionEvent(d.row.id, "sdk", takenFrame("m1"));
    await expect(d.sitting()).rejects.toThrow(ANSWERS_READ);
    const next = await createSession("todo", d.todo.id, "Do", "do");
    await expect(d.sitting(next.id)).rejects.toThrow(NOTHING_STORED_WAITS);
  });

  it("says no answer was read where one was settled without telling", async () => {
    const d = await aDo();
    const a = await d.ask("Ship it?");
    await answerDeferredQuestion(a.id, ["Yes"], null);
    await markDeferredSpent(a.id);
    await expect(d.sitting()).rejects.toThrow(NOTHING_STORED_WAITS);
  });

  it("leaves an unread answer a role gave to the role's own wait", async () => {
    const d = await aDo();
    const q = await holdQuestion({ productId: d.todo.productId, todoId: d.todo.id, sessionId: d.row.id, question: "Covered?", options: [{ label: "Yes" }, { label: "No" }], heldFor: "ops_manager" });
    await answerDeferredQuestion(q.id, ["Yes"], null);
    await markDeferredTold(q.id, d.row.id, "m1");
    await expect(d.sitting()).rejects.toThrow(NOTHING_STORED_WAITS);
  });
});
