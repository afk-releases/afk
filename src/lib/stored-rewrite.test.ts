import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionTells } from "@/lib/session-tells";
import * as storeDeferredQuestions from "@/lib/store/bound/deferred-questions";
import * as storeProducts from "@/lib/store/bound/products";
import * as storeSessions from "@/lib/store/bound/sessions";
import * as storeSettings from "@/lib/store/bound/settings";
import * as storeTodoWrites from "@/lib/store/bound/todo-writes";
import { COLD_READER_RULE } from "@/lib/preambles";
import { REWRITE_MAX_TRIES, STORED_REWRITE_KEY, claimRewrite, rewritePass } from "@/lib/stored-rewrite";
import { storedRewriteMessage } from "@/lib/wakes";

/**
 * The cards already in the Inbox, rewritten once (AFK-764): the first boot
 * wakes each asker with an open card exactly once, a second boot wakes none,
 * and a wake that fails is tried again rather than lost.
 */
async function askers() {
  const product = await storeProducts.createProduct(`Rewrite ${crypto.randomUUID()}`);
  const todo = await storeTodoWrites.createTodo(product.id, "Bookings", { creator: "human" });
  const doRow = await storeSessions.createSession("todo", todo.id, "Do", "do");
  const explore = await storeSessions.createSession("product", product.id, "An exploration");
  const role = await storeSessions.createSession("product", product.id, "Ops manager", "ops_manager");
  const ask = (sessionId: string, todoId: string | null, question: string) =>
    storeDeferredQuestions.deferQuestion({
      productId: product.id,
      todoId,
      sessionId,
      question,
      header: "AFK-1 token",
      options: [{ label: "Yes", recommended: true }, { label: "No" }],
    });
  await ask(doRow.id, todo.id, "Split the store?");
  await ask(doRow.id, todo.id, "Split it where?");
  await ask(explore.id, null, "Keep the sitting?");
  await ask(role.id, null, "Rotate the token?");
  // Held with a role: out with that role, not in the Inbox, so not this one's.
  await storeDeferredQuestions.holdQuestion({
    productId: product.id,
    todoId: todo.id,
    sessionId: doRow.id,
    question: "Is stg yours?",
    options: [{ label: "Yes" }, { label: "No" }],
    heldFor: "ops_manager",
  });
  return { product, todo, doRow, explore, role };
}

describe("today's stored cards are rewritten once (AFK-764)", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await storeSettings.deleteSetting(STORED_REWRITE_KEY);
    for (const q of await storeDeferredQuestions.listAllOpenDeferredQuestions()) await storeDeferredQuestions.withdrawDeferredQuestion(q.id, "the next test");
  });

  it("wakes each asker once, with its own cards and the rule, and a second boot wakes none", async () => {
    const { todo, explore, role } = await askers();
    const told: { key: string; text: string }[] = [];
    vi.spyOn(sessionTells, "tellAsker").mockImplementation(async (asker, message) => {
      told.push({ key: asker.todoId ?? asker.sessionId, text: message("REF-1") });
      return "told";
    });

    const state = await claimRewrite();
    expect(Object.keys(state.owed).sort()).toEqual(
      [`questions:${todo.id}`, `questions:${explore.id}`, `questions:${role.id}`].sort(),
    );
    await rewritePass({ spacingMs: 0 });
    expect(told.map((t) => t.key).sort()).toEqual([todo.id, explore.id, role.id].sort());
    const toDo = told.find((t) => t.key === todo.id)!.text;
    expect(toDo).toContain("Split the store?");
    expect(toDo).toContain("Split it where?");
    expect(toDo).not.toContain("Is stg yours?");
    expect(toDo).toContain(COLD_READER_RULE);
    expect(toDo).toContain("wait_for({ sitting: true })");
    expect(told.find((t) => t.key === explore.id)!.text).not.toContain("wait_for");

    // The next boot: the setting is there, and nobody is owed it.
    expect((await claimRewrite()).owed).toEqual({});
    await rewritePass({ spacingMs: 0 });
    expect(told).toHaveLength(3);
  });

  it("drops an asker nothing will reach, and one whose cards are already settled", async () => {
    const { explore, role } = await askers();
    await claimRewrite();
    await storeDeferredQuestions.withdrawDeferredQuestion((await storeDeferredQuestions.openDeferredQuestionsOfSession(role.id))[0]!.id, "settled");
    const tell = vi.spyOn(sessionTells, "tellAsker").mockResolvedValue("gone");
    const outcomes = await rewritePass({ spacingMs: 0 });
    expect(outcomes[`questions:${explore.id}`]).toBe("gone");
    expect(outcomes[`questions:${role.id}`]).toBe("settled");
    expect(tell).toHaveBeenCalledTimes(2);
    expect((await claimRewrite()).owed).toEqual({});
  });

  it("keeps an asker whose wake failed, tries it again, and gives up after its tries", async () => {
    const { explore } = await askers();
    await claimRewrite();
    const tell = vi.spyOn(sessionTells, "tellAsker").mockImplementation(async (asker) => {
      if (asker.sessionId === explore.id) throw new Error("OpenBao is sealed");
      return "told";
    });
    expect((await rewritePass({ spacingMs: 0 }))[`questions:${explore.id}`]).toBe("failed");
    expect((await claimRewrite()).owed).toEqual({
      [`questions:${explore.id}`]: { todoId: null, sessionId: explore.id, tries: 1 },
    });

    tell.mockResolvedValue("told");
    expect(await rewritePass({ spacingMs: 0 })).toEqual({ [`questions:${explore.id}`]: "told" });
    expect((await claimRewrite()).owed).toEqual({});

    await storeSettings.setSetting(
      STORED_REWRITE_KEY,
      JSON.stringify({ at: "x", owed: { [`questions:${explore.id}`]: { todoId: null, sessionId: explore.id, tries: REWRITE_MAX_TRIES } } }),
    );
    tell.mockClear();
    expect(await rewritePass({ spacingMs: 0 })).toEqual({ [`questions:${explore.id}`]: "given up" });
    expect(tell).not.toHaveBeenCalled();
  });

  it("spaces the wakes out", async () => {
    await askers();
    await claimRewrite();
    vi.spyOn(sessionTells, "tellAsker").mockResolvedValue("told");
    const slept: number[] = [];
    await rewritePass({ spacingMs: 15_000, sleep: async (ms) => void slept.push(ms) });
    expect(slept).toEqual([15_000, 15_000]);
  });

  it("names each card by its id, and asks for a subject without the ref", () => {
    const text = storedRewriteMessage("ACME-170", [{ id: "q-1", question: "Rotate?", header: "ACME-170 token" }], true);
    expect(text).toContain('- q-1 ("ACME-170 token"): "Rotate?"');
    expect(text).toContain("doesn't repeat your ref");
    expect(text).toMatch(/^The platform woke ACME-170 once/);
  });
});
