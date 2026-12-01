import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { giveGrant } from "@/lib/store/bound/reach";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { batchText, composeStoreCheck, refsNamed, storeCheck, STORED_SHOWN } from "@/lib/store-check";

describe("the store check (AFK-1574)", () => {
  it("finds every ref a batch names, in its questions, headers and options, once each", () => {
    const text = batchText([
      {
        question: "Does AFK-12 still need the key, or did afk-7 mint it?",
        header: "Key for AFK-12",
        options: [{ label: "Mint it", description: "as ACME-3 did" }, { label: "Wait" }],
      },
    ]);
    expect(refsNamed(text, ["AFK", "ACME"])).toEqual(["AFK-12", "AFK-7", "ACME-3"]);
    expect(refsNamed("UTF-8 and GPT-4", [])).toEqual([]);
  });

  it("lists the product's open asks, and the waiting questions newest first, marking the asker's own", () => {
    const check = composeStoreCheck(
      [
        { ref: "AFK-1", title: "Grant the App", hold: "ask" },
        { ref: "AFK-2", title: "Amend the policy", hold: "trust" },
        { ref: "AFK-3", title: "Build it", hold: null },
      ],
      [
        { header: "Old", question: "First?", sessionId: "s-other", todoId: "t-9" },
        { header: null, question: "Second?", sessionId: "s-me", todoId: null },
      ],
      new Map([["t-9", "AFK-9"]]),
      [{ ref: "AFK-4", title: "Done already", state: "closed", outcome: "done" }],
      "s-me",
    );
    expect(check.asks).toEqual([{ ref: "AFK-1", title: "Grant the App" }]);
    expect(check.stored).toEqual([
      { header: null, question: "Second?", asker: null, yours: true },
      { header: "Old", question: "First?", asker: "AFK-9", yours: false },
    ]);
    expect(check.storedMore).toBe(0);
    expect(check.named).toEqual([{ ref: "AFK-4", title: "Done already", state: "closed", outcome: "done" }]);
  });

  it("caps the waiting questions it lists, counts the rest, and cuts a long one", () => {
    const waiting = Array.from({ length: STORED_SHOWN + 3 }, (_, i) => ({
      header: null,
      question: i === STORED_SHOWN + 2 ? "x".repeat(500) : `Q${i}?`,
      sessionId: "s",
      todoId: null,
    }));
    const check = composeStoreCheck([], waiting, new Map(), [], "me");
    expect(check.stored).toHaveLength(STORED_SHOWN);
    expect(check.storedMore).toBe(3);
    expect(check.stored[0].question).toHaveLength(240);
    expect(check.stored[0].question.endsWith("…")).toBe(true);
  });
});

describe("the store check names only what the asker may read (AFK-1616)", () => {
  let n = 0;
  it("leaves out another client's todo without a grant, and names it with one", async () => {
    n += 1;
    const acme = await createClient(`Acme check ${n}`);
    const other = await createClient(`Other check ${n}`);
    const mine = await createProduct(`Mine check ${n}`, { clientId: acme.id });
    const theirs = await createProduct(`Theirs check ${n}`, { clientId: other.id });
    const own = await createTodo(mine.id, "Our work", BY_HUMAN, "ours");
    const theirTodo = await createTodo(theirs.id, "Their secret work", BY_HUMAN, "theirs");
    const session = await createSession("product", mine.id, "A Do");
    const batch = [{ question: `Is ${own.ref} blocked on ${theirTodo.ref}?`, options: [{ label: "Yes" }, { label: "No" }] }];

    const refused = await storeCheck(mine.id, session.id, batch);
    expect(refused.named.map((t) => t.ref)).toEqual([own.ref]);

    await giveGrant({ readerProductId: mine.id, ownerClientId: other.id, width: "product", productId: theirs.id, givenBy: "Avery" });
    const granted = await storeCheck(mine.id, session.id, batch);
    expect(granted.named.map((t) => t.ref)).toEqual([own.ref, theirTodo.ref]);
  });
});
