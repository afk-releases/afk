import { beforeEach, describe, expect, it, vi } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { HELD_FOR_ORIGIN } from "../domain/cards";
import { takenFrame } from "../engine-taken";
import { productTools } from "../harness-mcp";
import { draftCard } from "../loose-end-drafts";
import { holdQuestion, markDeferredTold, settleHeldQuestion } from "../store/bound/deferred-questions";
import { createProduct, getTodo, setTodoOnActivity } from "../store/bound/products";
import { appendSessionEvent, createSession, setSessionCliId } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { NOTHING_HELD } from "./wait-inputs";

/**
 * What `wait_for({ role: true })` says of what a role or the filer settled
 * while the Do has yet to read it (AFK-15354), by the store's record. A
 * batch asked again is `session-asking-settled.test.ts`'s, through a live
 * session.
 */

/** Each runs once: as the wait is about to be read for what is still held, and as it is about to be written. */
const during = vi.hoisted(() => ({ read: null as (() => Promise<unknown>) | null, write: null as (() => Promise<unknown>) | null }));
vi.mock("../store/bound/deferred-questions", async (actual) => {
  const real = await actual<typeof import("../store/bound/deferred-questions")>();
  return {
    ...real,
    heldQuestionsFor: async (todoId: string) => {
      const run = during.read;
      during.read = null;
      await run?.();
      return await real.heldQuestionsFor(todoId);
    },
  };
});
vi.mock("../store/bound/products", async (actual) => {
  const real = await actual<typeof import("../store/bound/products")>();
  return {
    ...real,
    setTodoWait: async (...args: Parameters<typeof real.setTodoWait>) => {
      const run = during.write;
      during.write = null;
      await run?.();
      return await real.setTodoWait(...args);
    },
  };
});
beforeEach(() => {
  during.read = null;
  during.write = null;
});

let n = 0;
async function aDo() {
  const product = await createProduct(`Waits on a role ${++n}`);
  const todo = await createTodo(product.id, "Asked", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  await setSessionCliId(row.id, `cli-${row.id}`);
  const filer = await createSession("product", product.id, "The filer");
  const finish = vi.fn();
  const wait = (await productTools(product.id, row.id, todo.id, { hooks: { holdsCard: true, finish } as never })).find((t) => t.name === "wait_for")!;
  const hold = async (question: string, more: Partial<Parameters<typeof holdQuestion>[0]> = {}) =>
    await holdQuestion({ productId: product.id, todoId: todo.id, sessionId: row.id, question, options: [{ label: "Yes" }, { label: "No" }], heldFor: "ops_manager", ...more });
  const settle = async (id: string, forwarded = false) =>
    await settleHeldQuestion(id, { labels: forwarded ? [] : ["Yes"], typed: null, by: "the ops manager", why: "covered", forwarded });
  return {
    product,
    filer,
    finish,
    hold,
    settle,
    /** Settled, and told in the message `uuid`. */
    told: async (id: string, uuid: string, forwarded = false) => {
      await settle(id, forwarded);
      await markDeferredTold(id, row.id, uuid);
    },
    reads: async (uuid: string) => await appendSessionEvent(row.id, "sdk", takenFrame(uuid)),
    /** What the call throws, or "" where it writes the wait. */
    wait: async () => await Promise.resolve().then(() => wait.run({ role: true, why: "the answer" } as never)).then(() => "", (e: Error) => e.message),
    stands: async () => {
      const t = (await getTodo(todo.id))!;
      return { kind: t.waitOn?.kind ?? null, due: t.waitMetAt !== null };
    },
  };
}

describe("wait_for({ role: true }) and what the Do has yet to read (AFK-15354)", () => {
  it("names what was settled while another question is held, and waits on that one once it is read", async () => {
    const d = await aDo();
    const a = await d.hold("Covered?", { header: "Cover" });
    await d.hold("And the docs?");
    await d.told(a.id, "m1");
    const said = await d.wait();
    expect(said).toContain('what you had held for a role, or for the session that filed this todo, has been settled ("Cover"), and you have not read what came of it yet');
    expect(said).toContain("which reaches you once this turn ends, if not before. End your turn now, with no wait. Don't go on with a pick of your own, and don't say nobody answered.");
    expect(said).toContain("If it is already above in this conversation, carry on with it.");
    expect(said).toContain("What else is held still waits: once you have read this, wait for it then.");
    expect(await d.stands()).toEqual({ kind: null, due: false });
    expect(d.finish).not.toHaveBeenCalled();
    await d.reads("m1");
    expect(await d.wait()).toBe("");
    expect(await d.stands()).toEqual({ kind: "role", due: false });
  });

  it("says the same of a question the filer sent on, and nothing is held once it is read", async () => {
    const d = await aDo();
    const a = await d.hold("Covered?", { heldFor: HELD_FOR_ORIGIN, deliveredTo: d.filer.id });
    await d.told(a.id, "m1", true);
    const said = await d.wait();
    expect(said).toMatch(/has been settled \("Covered\?"\), and you have not read.*carry on with it\.$/);
    expect(said).not.toContain("has answered");
    await d.reads("m1");
    expect(await d.wait()).toBe(NOTHING_HELD);
  });

  it("counts a command the role placed as unread", async () => {
    const d = await aDo();
    const a = await d.hold("Run the prune?", { command: { title: "Prune", why: "room", command: "prune", productId: d.product.id, ref: null } });
    await d.told(a.id, "m1", true);
    expect(await d.wait()).toContain('has been settled ("Run the prune?")');
  });

  it("names what was told while it read what is held", async () => {
    const d = await aDo();
    const a = await d.hold("Covered?");
    during.read = async () => await d.told(a.id, "m1");
    expect(await d.wait()).toContain("you have not read what came of it yet");
  });

  it("parks a Do with no live session on what is settled and untold, due at once", async () => {
    const d = await aDo();
    await d.settle((await d.hold("Covered?")).id);
    expect(await d.wait()).toBe("");
    expect(await d.stands()).toEqual({ kind: "role", due: true });
  });

  it("stamps the wait due where what it waits on is told as the wait is written", async () => {
    const d = await aDo();
    const a = await d.hold("Covered?");
    await d.hold("And the docs?");
    during.write = async () => await d.told(a.id, "m1");
    expect(await d.wait()).toBe("");
    expect(await d.stands()).toEqual({ kind: "role", due: true });
  });

  it("waits for nothing on a drafted loose end settled and untold", async () => {
    const d = await aDo();
    const a = await d.hold("File it?", { card: draftCard({ title: "Fix it", body: "", productId: d.product.id, product: d.product.name, epic: null, finding: "", from: "AFK-0" }) });
    await d.settle(a.id);
    expect(await d.wait()).toBe(NOTHING_HELD);
  });
});
