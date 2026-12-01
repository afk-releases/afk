import { describe, expect, it } from "vitest";
import * as storeDecks from "@/lib/store/bound/decks";
import * as storeDeferredQuestions from "@/lib/store/bound/deferred-questions";
import * as storeProducts from "@/lib/store/bound/products";
import * as storeSessions from "@/lib/store/bound/sessions";
import * as storeTodoWrites from "@/lib/store/bound/todo-writes";
import { againstRecommendation, droppedUnseen, storedCards } from "@/lib/deferred-questions";
import { answerStoredCard } from "@/lib/stored-card-answers";

/**
 * A stored batch stays a chain wherever its answer lands (AFK-761), and
 * shows only its head until its premise holds (AFK-1581): a recommended
 * answer opens the next, and one against it drops the held rest unseen.
 */
async function aBatch(asker: "architecture" | "do") {
  const product = await storeProducts.createProduct(`Chain ${crypto.randomUUID()}`);
  await storeProducts.setProductRole(product.id, "product_manager", true);
  // A pass's questions were staged at the sitting (AFK-687); since AFK-1905
  // they are cards, as a Do's are.
  const todo = asker === "do" ? await storeTodoWrites.createTodo(product.id, "Bookings", { creator: "human" }) : null;
  const session = todo
    ? await storeSessions.createSession("todo", todo.id, "Do", "do")
    : await storeSessions.createSession("product", product.id, "Codebase pass", "architecture");
  const batchId = crypto.randomUUID();
  const ask = (question: string, position: number, labels: [string, string]) =>
    storeDeferredQuestions.deferQuestion({
      productId: product.id,
      todoId: todo?.id ?? null,
      sessionId: session.id,
      question,
      header: question.slice(0, 20),
      options: [{ label: labels[0], recommended: true }, { label: labels[1] }],
      batchId,
      position,
    });
  const first = await ask("Split the store?", 0, ["Split it", "Keep it"]);
  const second = await ask("Split it where?", 1, ["By table", "By domain"]);
  const third = await ask("Split it when?", 2, ["Now", "Later"]);
  return { product, first, second, third };
}

describe("a stored batch is a chain (AFK-761)", () => {
  it("cards a pass's batch on a sitting product a head at a time, and adds no slide (AFK-1905)", async () => {
    const { product, first, second, third } = await aBatch("architecture");
    const deck = await storeDecks.createDeck(product.id);
    const ids = async () => (await storedCards()).filter((q) => [first.id, second.id, third.id].includes(q.id)).map((q) => q.id);
    expect(await ids()).toEqual([first.id]);

    // Its premise held: the next card opens at once (AFK-1581).
    expect(await answerStoredCard(first.id, ["Split it"], null)).not.toBeNull();
    expect(await ids()).toEqual([second.id]);

    // Against the recommendation: the third was never shown, and is dropped unseen.
    expect(await answerStoredCard(second.id, ["By domain"], null)).toMatchObject({ labels: ["By domain"] });
    expect(await storeDeferredQuestions.getDeferredQuestion(third.id)).toMatchObject({
      answeredAt: null,
      withdrawnReason: "it assumed By table, and you answered By domain",
    });
    expect(await storeDecks.listSlidesForDeck(deck.id)).toEqual([]);
  });

  it("keeps the rest of the batch on the recommended answer, and drops only what follows a later turn", async () => {
    const { first, second, third } = await aBatch("do");
    expect(await answerStoredCard(first.id, ["Split it"], null)).not.toBeNull();
    expect((await storeDeferredQuestions.getDeferredQuestion(second.id))!.withdrawnAt).toBeNull();
    // Other, typed, goes against the recommendation as much as another option.
    expect(await answerStoredCard(second.id, ["By table"], "by table, but sessions first")).not.toBeNull();
    expect(await storeDeferredQuestions.getDeferredQuestion(third.id)).toMatchObject({
      withdrawnReason: 'it assumed By table, and you answered By table, "by table, but sessions first"',
    });
  });

  it("shows a Do's batch one card at a time, and drops the held rest unseen (AFK-1581)", async () => {
    const { first, second, third } = await aBatch("do");
    const ids = async () => (await storedCards()).filter((q) => [first.id, second.id, third.id].includes(q.id)).map((q) => q.id);
    expect(await ids()).toEqual([first.id]);
    // A held question is not answerable until its premise holds.
    expect(await answerStoredCard(second.id, ["By table"], null)).toBeNull();

    expect(await answerStoredCard(first.id, ["Keep it"], null)).not.toBeNull();
    expect(await ids()).toEqual([]);
    for (const q of [second, third]) {
      const row = (await storeDeferredQuestions.getDeferredQuestion(q.id))!;
      expect(row.withdrawnReason).toBe("it assumed Split it, and you answered Keep it");
      expect(droppedUnseen(row)).toBe(true);
    }
  });

  it("withdraws the questions held behind a withdrawn one", async () => {
    const { first, second, third } = await aBatch("do");
    expect(await answerStoredCard(first.id, ["Split it"], null)).not.toBeNull();
    expect(await storeDeferredQuestions.withdrawDeferredQuestion(second.id, "moot now")).toBe(true);
    expect(await storeDeferredQuestions.getDeferredQuestion(third.id)).toMatchObject({ withdrawnReason: "moot now" });
    expect(droppedUnseen((await storeDeferredQuestions.getDeferredQuestion(third.id))!)).toBe(false);
  });

  it("drops nothing after a question that recommends nothing", () => {
    const options = [{ label: "Yes" }, { label: "No" }];
    expect(againstRecommendation({ options, labels: ["No"], typed: null })).toBe(false);
    expect(againstRecommendation({ options: [{ label: "Yes", recommended: true }, { label: "No" }], labels: ["Yes"], typed: null })).toBe(false);
  });
});
