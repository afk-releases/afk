// AFK-743. A session takes back what it stored for the user once the
// conversation settles it another way, and only what it stored.

import { describe, expect, it, vi } from "vitest";
import { answerDeferredQuestion, deferQuestion, getDeferredQuestion, holdQuestion } from "@/lib/store/bound/deferred-questions";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { storedCards } from "@/lib/deferred-questions";
import { productTools } from "@/lib/harness-mcp";
import { STORED_QUESTIONS_RULE } from "@/lib/preambles";
import type { TextTool } from "../harness-tool";

const options = [{ label: "Yes", recommended: true }, { label: "No" }];

async function product() {
  return await createProduct(`Withdraw ${Math.random().toString(36).slice(2)}`);
}

/** The tool as a session holding a card surface sees it. */
async function withdrawFor(productId: string, sessionId: string, attached?: string) {
  const tools = await productTools(productId, sessionId, attached, { ask: vi.fn(async () => "asked") });
  const t = tools.find((x) => x.name === "withdraw_questions") as TextTool | undefined;
  return async (questions: string[], reason = "settled in the conversation") =>
    JSON.parse(await t!.run({ questions, reason } as never)) as {
      withdrawn: number;
      outcomes: ({ question: string; withdrawn: true } | { question: string; refused: string })[];
    };
}

async function stored(productId: string, sessionId: string, question: string, todoId: string | null = null) {
  return await deferQuestion({ productId, todoId, sessionId, question, options });
}

describe("withdraw_questions", () => {
  it("is served beside ask_questions, and not where nobody can be asked", async () => {
    const p = await product();
    const session = await createSession("product", p.id, "Exploration");
    expect((await productTools(p.id, session.id)).some((t) => t.name === "withdraw_questions")).toBe(false);
    expect(
      (await productTools(p.id, session.id, undefined, { ask: vi.fn(async () => "asked") })).some(
        (t) => t.name === "withdraw_questions",
      ),
    ).toBe(true);
  });

  it("takes an exploration's stored card out of the Inbox, by its text", async () => {
    const p = await product();
    const session = await createSession("product", p.id, "Exploration");
    const q = await stored(p.id, session.id, "Should the gauge read weekly?");
    expect((await storedCards()).map((c) => c.id)).toContain(q.id);

    const result = await (await withdrawFor(p.id, session.id))(["Should the gauge read weekly?"]);

    expect(result.withdrawn).toBe(1);
    expect(result.outcomes).toEqual([{ question: q.question, withdrawn: true }]);
    expect((await getDeferredQuestion(q.id))?.withdrawnAt).not.toBeNull();
    expect((await storedCards()).map((c) => c.id)).not.toContain(q.id);
  });

  it("takes one back by its stored id too", async () => {
    const p = await product();
    const session = await createSession("product", p.id, "Exploration");
    const q = await stored(p.id, session.id, "Keep the old route?");
    expect((await (await withdrawFor(p.id, session.id))([q.id])).withdrawn).toBe(1);
  });

  it("refuses another session's question, and leaves it standing", async () => {
    const p = await product();
    const asker = await createSession("product", p.id, "Asker");
    const other = await createSession("product", p.id, "Other");
    const q = await stored(p.id, asker.id, "Ship on Friday?");

    const result = await (await withdrawFor(p.id, other.id))(["Ship on Friday?", q.id]);

    expect(result.withdrawn).toBe(0);
    for (const o of result.outcomes) expect(o).toMatchObject({ refused: expect.stringMatching(/another session asked it/) });
    expect((await getDeferredQuestion(q.id))?.withdrawnAt).toBeNull();
  });

  it("refuses a question already answered, or already withdrawn", async () => {
    const p = await product();
    const session = await createSession("product", p.id, "Exploration");
    const answered = await stored(p.id, session.id, "Answered already?");
    await answerDeferredQuestion(answered.id, ["Yes"], null);
    const withdraw = await withdrawFor(p.id, session.id);
    await stored(p.id, session.id, "Twice?");
    await withdraw(["Twice?"]);

    const result = await withdraw(["Answered already?", "Twice?"]);

    expect(result.withdrawn).toBe(0);
    expect(result.outcomes[0]).toMatchObject({ refused: expect.stringMatching(/already answered/) });
    expect(result.outcomes[1]).toMatchObject({ refused: expect.stringMatching(/already withdrawn/) });
    expect((await getDeferredQuestion(answered.id))?.labels).toEqual(["Yes"]);
  });

  it("refuses what no stored question reads, and a question held with a role", async () => {
    const p = await product();
    const todo = await createTodo(p.id, "Work", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do", "do");
    await holdQuestion({
      productId: p.id,
      todoId: todo.id,
      sessionId: session.id,
      question: "May I restart the tier?",
      options,
      heldFor: "ops_manager",
    });

    const result = await (await withdrawFor(p.id, session.id, todo.id))(["Never asked?", "May I restart the tier?"]);

    expect(result.outcomes[0]).toMatchObject({ refused: expect.stringMatching(/no stored question/) });
    expect(result.outcomes[1]).toMatchObject({ refused: expect.stringMatching(/held with the ops manager/) });
  });

  /* A revive or a fresh Start is the same Do to the user, so its card is
     the todo's, whichever of its sessions stored it. */
  it("lets a Do take back what an earlier session on its todo stored", async () => {
    const p = await product();
    const todo = await createTodo(p.id, "Work", BY_HUMAN);
    const earlier = await createSession("todo", todo.id, "Do", "do");
    const now = await createSession("todo", todo.id, "Do", "do");
    const q = await stored(p.id, earlier.id, "Which port?", todo.id);

    expect((await (await withdrawFor(p.id, now.id, todo.ref))(["Which port?"])).withdrawn).toBe(1);
    expect((await getDeferredQuestion(q.id))?.withdrawnAt).not.toBeNull();
  });

  /* Every ops manager wake is a fresh session (AFK-4457): a standing role
     asks as the role, so a later session takes back an earlier one's card,
     on its own product and of its own role only. */
  it("lets a later session of a standing role take back what an earlier one stored, and no other role's or product's", async () => {
    const p = await product();
    const elsewhere = await product();
    const earlier = await createSession("product", p.id, "Ops manager", "ops_manager");
    const now = await createSession("product", p.id, "Ops manager", "ops_manager");
    const lead = await createSession("product", p.id, "Security lead", "security_lead");
    const away = await createSession("product", elsewhere.id, "Ops manager", "ops_manager");
    const mine = await stored(p.id, earlier.id, "Deliver 71abcb6 to hub?");
    const theirs = await stored(p.id, lead.id, "Widen the allow-list?");
    const other = await stored(elsewhere.id, away.id, "Deliver 71abcb6 to hub?");

    const result = await (await withdrawFor(p.id, now.id))(["Deliver 71abcb6 to hub?", "Widen the allow-list?"]);

    expect(result.withdrawn).toBe(1);
    expect(result.outcomes[1]).toMatchObject({ refused: expect.stringMatching(/another session asked it/) });
    expect((await getDeferredQuestion(mine.id))?.withdrawnAt).not.toBeNull();
    expect((await getDeferredQuestion(theirs.id))?.withdrawnAt).toBeNull();
    expect((await getDeferredQuestion(other.id))?.withdrawnAt).toBeNull();
  });

  it("keeps a withdrawal that happened where joining its re-placing to the item fails (AFK-14540)", async () => {
    vi.doMock("../inbox-replaces", () => ({ joinReplaced: async () => { throw new Error("the store went away"); } }));
    try {
      const p = await product();
      const session = await createSession("product", p.id, "Ops manager", "ops_manager");
      const q = await stored(p.id, session.id, "Deliver 71abcb6 to hub?");
      const result = await (await withdrawFor(p.id, session.id))([q.id], "Re-placed as 0123abcd");
      expect(result.outcomes).toEqual([{ question: q.question, withdrawn: true }]);
      expect((await getDeferredQuestion(q.id))?.withdrawnAt).not.toBeNull();
    } finally {
      vi.doUnmock("../inbox-replaces");
    }
  });

  it("is in every product session's briefing", () => {
    expect(STORED_QUESTIONS_RULE).toMatch(/withdraw_questions/);
  });
});
