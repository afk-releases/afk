import { describe, expect, it } from "vitest";
import { columnFor, waitChainsFor } from "@/lib/activity";
import { addTodoNeed, parkTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getProduct, getTodo, setTodoHold, setTodoOnActivity, setTodoWait } from "@/lib/store/bound/products";
import { createRangeReview, endRangeReview, setRangeReviewFixes } from "@/lib/store/bound/range-reviews";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { type WaitChain } from "@/lib/domain/route-contracts";
import { BY_HUMAN, type Todo, type TodoWait, BY_PLATFORM } from "@/lib/domain/todos";
import { chainFor } from "@/lib/ref-sight";
import type { Sight } from "@/lib/sight";
import { waitLine } from "@/lib/wait-kinds";

/*
 * AFK-1923: a card waiting on a todo that waits on a person's card sat in
 * Blocked, one step back from the person who could move it. On 22 Oct six
 * of Blocked's 16 cards were really waiting on Laurence. These go through
 * the store, since the chain is read from rows.
 */

async function board() {
  const product = await createProduct(`Chains ${Math.random()}`);
  const make = (title: string) => createTodo(product.id, title, BY_HUMAN);
  /** On Activity, its Do parked on `on`. */
  const park = async (todo: Todo, on: TodoWait) => {
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoWait(BY_PLATFORM, todo.id, { on, why: "parked" });
  };
  const onTodo = (t: Todo): TodoWait => ({ kind: "todo", todoId: t.id, ref: t.ref });
  return { product, make, park, onTodo };
}

/** Where a card sits and what its line says, as Activity reads them. */
async function placed(id: string) {
  const todo = (await getTodo(id))!;
  const chain = (await waitChainsFor([todo])).get(id) ?? null;
  return { column: columnFor(todo, null, chain), line: todo.waitOn ? waitLine(todo.waitOn, chain) : null, chain };
}

describe("a card's chain of waits (AFK-1923)", () => {
  it("sits in Waiting on people two steps from an ask, naming the ask", async () => {
    const { make, park, onTodo } = await board();
    const [a, b, ask] = [await make("A"), await make("B"), await make("the ask")];
    await setTodoHold(ask.id, "ask", null, null);
    await addTodoNeed(BY_PLATFORM, b.id, ask.id);
    await park(a, onTodo(b));
    // B is unstarted: it can't move until the ask is lifted (AFK-1911's answer, 24 Oct).
    expect(await placed(a.id)).toMatchObject({ column: "needs_you", line: `${b.ref} closing · behind the ask ${ask.ref}` });
  });

  it("follows a chain of three to a Do parked on its card", async () => {
    const { make, park, onTodo } = await board();
    const [a, b, c, d] = [await make("A"), await make("B"), await make("C"), await make("D")];
    await park(a, onTodo(b));
    await park(b, onTodo(c));
    await park(c, onTodo(d));
    await park(d, { kind: "card" });
    expect(await placed(a.id)).toMatchObject({
      column: "needs_you",
      line: `${b.ref} closing · behind your answer on ${d.ref}`,
      chain: { behind: { act: "card", ref: d.ref, direct: false } },
    });
    // Every card on the chain reads it, from one call for the board.
    const chains = await waitChainsFor([(await getTodo(a.id))!, (await getTodo(b.id))!, (await getTodo(c.id))!]);
    expect([...chains.values()].map((c) => c.behind?.ref)).toEqual([d.ref, d.ref, d.ref]);
    // The end lifted, the chain ends at work.
    await setTodoState(BY_PLATFORM, d.id, "closed", "done");
    expect(await placed(a.id)).toMatchObject({ column: "blocked", line: `${b.ref} closing`, chain: { behind: null } });
  });

  it("stays Blocked where the chain ends at work, started or not", async () => {
    const { make, park, onTodo } = await board();
    const [a, b, c] = [await make("A"), await make("B"), await make("C")];
    await park(a, onTodo(b));
    await addTodoNeed(BY_PLATFORM, b.id, c.id);
    expect(await placed(a.id)).toMatchObject({ column: "blocked", line: `${b.ref} closing` });
    // C started and resting on the world is work in flight too.
    await setTodoOnActivity(BY_PLATFORM, c.id, true);
    expect(await placed(a.id)).toMatchObject({ column: "blocked" });
  });

  it("names the hold once where it is the todo waited on", async () => {
    const { make, park, onTodo } = await board();
    const [a, trust, b] = [await make("A"), await make("the trust"), await make("B")];
    await setTodoHold(trust.id, "trust", null, null);
    await park(a, onTodo(trust));
    expect(await placed(a.id)).toMatchObject({ column: "needs_you", line: `the trust ${trust.ref} closing` });
    await park(b, { kind: "install", commit: "0123456789" });
    await park(a, onTodo(b));
    expect(await placed(a.id)).toMatchObject({ column: "needs_you", line: `${b.ref} closing · behind an install on it` });
  });

  it("follows a Do parked on its needs, from those written since its start, and says Start resumes it", async () => {
    const { make, park } = await board();
    const [a, work, ask, before] = [await make("A"), await make("work"), await make("the ask"), await make("before")];
    await setTodoHold(ask.id, "ask", null, null);
    await setTodoHold(before.id, "ask", null, null);
    // A need a person's Start went past holds nothing.
    await addTodoNeed(BY_PLATFORM, a.id, before.id);
    await park(a, { kind: "needs" });
    await parkTodoNeed(BY_PLATFORM, a.id, work.id);
    expect(await placed(a.id)).toMatchObject({ column: "blocked", line: "the todos it needs closing · Start resumes it" });
    // Any chain ending at a person moves the card, and the line names it.
    await parkTodoNeed(BY_PLATFORM, a.id, ask.id);
    expect(await placed(a.id)).toMatchObject({
      column: "needs_you",
      line: `the todos it needs closing · behind the ask ${ask.ref} · Start resumes it`,
    });
  });

  it("follows a message wait to the Do its session name ends in", async () => {
    const { product, make, park } = await board();
    const [a, b] = [await make("A"), await make("B")];
    await park(b, { kind: "sitting" });
    const slug = (await getProduct(product.id))!.slug;
    await park(a, { kind: "session", name: `${slug}/do/${b.ref}` });
    expect(await placed(a.id)).toMatchObject({ column: "needs_you", line: `a message from ${slug}/do/${b.ref} · behind your answer on ${b.ref}` });
    // An exploration's name reaches no todo.
    await park(a, { kind: "session", name: `${slug}/explore/${b.ref}` });
    expect(await placed(a.id)).toMatchObject({ column: "blocked", chain: null });
  });

  it("follows a delivery wait on a held target to its open fixes (AFK-2246)", async () => {
    const { product, make, park } = await board();
    const fixes = [await make("fix 1"), await make("fix 2"), await make("fix 3"), await make("fix 4")];
    const review = await createRangeReview({ productId: product.id, chain: "infra", target: "hub", ranges: [], askedBy: null });
    await endRangeReview(review.id, "failed", [], null);
    await setRangeReviewFixes(review.id, fixes.map((f) => f.ref));
    const a = await make("A");
    await park(a, { kind: "delivery", target: "hub", repo: "afk", commit: "0123456789abcdef" });
    const refs = fixes.map((f) => f.ref);
    expect(await placed(a.id)).toMatchObject({
      column: "blocked",
      line: `hub carrying afk 0123456 · held by the fixes ${refs.slice(0, 3).join(", ")} +1`,
    });
    // A fix behind a person's act is one more link.
    const ask = await make("the ask");
    await setTodoHold(ask.id, "ask", null, null);
    await addTodoNeed(BY_PLATFORM, fixes[1].id, ask.id);
    expect(await placed(a.id)).toMatchObject({ column: "needs_you", line: `hub carrying afk 0123456 · behind the ask ${ask.ref}` });
  });

  it("ends at a loop rather than walking it for ever", async () => {
    const { make, park, onTodo } = await board();
    const [a, b] = [await make("A"), await make("B")];
    await park(a, onTodo(b));
    await park(b, onTodo(a));
    expect(await placed(a.id)).toMatchObject({ column: "blocked", chain: { behind: null } });
  });
});

describe("a chain as a reader may see it (AFK-1923)", () => {
  const chain: WaitChain = {
    behind: { act: "ask", ref: "AFK-9", productId: "elsewhere", direct: false },
    fixes: [
      { ref: "AFK-7", productId: "here" },
      { ref: "AFK-8", productId: "elsewhere" },
    ],
  };
  const sight: Sight = { all: null, clients: {}, products: { here: "viewer" } };

  it("names nothing on a product they can't see", () => {
    const seen = chainFor(chain, sight)!;
    expect(seen).toEqual({ behind: { act: "ask", ref: "", productId: "", direct: false, hidden: true }, fixes: [{ ref: "AFK-7", productId: "here" }] });
    expect(waitLine({ kind: "todo", todoId: "t", ref: "AFK-3" }, seen)).toBe("AFK-3 closing · behind a person's act on a product you can't see");
  });

  it("leaves it whole for a reader of everything", () => {
    expect(chainFor(chain, { ...sight, all: sight.products.here })).toBe(chain);
  });
});
