import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { type TerraformTargetSpec } from "../domain/releases";
import { OPS_POLICY_TITLE } from "../domain/sessions";
import { BY_HUMAN, type ClosedTodoCursor, type ListedTodo, type Todo, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";
import { countStatements } from "./connection";

/**
 * The reads a list is built from (AFK-724): rows without their words, the
 * closed half a page at a time with its counts by aggregate, epics counted
 * without their members, session lists paged, and past decks counted in one
 * read.
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("Widget");
  const todo = async (title: string, by = BY_HUMAN) => await store.createTodo(product.id, title, by, `${title}'s body`);
  return { store, product, todo };
}

/** A whole todo as a list carries it. */
function listed(todo: Todo): ListedTodo {
  const { body: _body, acceptance: _acceptance, sentBackReason: _reason, accountModel: _model, ...rest } = todo;
  return rest;
}

const pause = () => new Promise((r) => setTimeout(r, 3));

describe("a todo's list row", () => {
  it("is the whole todo but its body, acceptance and a sent-back ask's reason", async () => {
    const { store, product, todo } = await board();
    const t = await todo("Rich");
    await store.setTodoReading(t.id, { kind: "defect", size: "M", landsCode: true, reason: "it says broken", model: "Sonnet" });
    await store.setTodoAcceptance(BY_PLATFORM, t.id, "1. It works");
    await store.setTodoSurfacesOn(BY_PLATFORM, t.id, "2099-01-01");
    const whole = (await store.getTodo(t.id))!;

    const [row] = await store.listOpenTodosForProduct(product.id);
    expect(row).toEqual(listed(whole));
    expect(row).not.toHaveProperty("body");
    expect(row).not.toHaveProperty("acceptance");
    expect(row).not.toHaveProperty("sentBackReason");
    // A pin's Kiro model is the whole todo's alone (AFK-8575).
    expect(whole.accountModel).toBeNull();
    expect(row).not.toHaveProperty("accountModel");
    expect(row.kindReason).toBe("it says broken");
  });

  it("lists only the open half for the board", async () => {
    const { store, product, todo } = await board();
    const a = await todo("A");
    const b = await todo("B");
    await store.setTodoState(BY_PLATFORM, a.id, "closed");
    expect((await store.listOpenTodosForProduct(product.id)).map((t) => t.ref)).toEqual([b.ref]);
  });
});

describe("the closed half", () => {
  async function closedBoard() {
    const { store, product, todo } = await board();
    const session = await store.createSession("product", product.id, "Filer");
    const agent = { creator: "agent" as const, sessionId: session.id };
    const made = [
      await todo("one"),
      await todo("two", agent),
      await todo("three"),
      await todo("four", agent),
      await todo("five"),
    ];
    await store.setTodoReading(made[0].id, { kind: "defect", size: "M", landsCode: true, reason: null, model: "Sonnet" });
    await store.setTodoReading(made[1].id, { kind: "defect", size: "M", landsCode: true, reason: null, model: "Sonnet" });
    await store.setTodoReading(made[2].id, { kind: "feature", size: "M", landsCode: true, reason: null, model: "Sonnet" });
    for (const t of made) {
      await store.setTodoState(BY_PLATFORM, t.id, "closed");
      await pause();
    }
    await todo("still open");
    return { store, product, made };
  }

  /** Every page of the half, following the cursor, as refs. */
  async function pages(
    store: Awaited<ReturnType<typeof board>>["store"],
    productId: string,
    filter = { kinds: [] } as Parameters<typeof store.closedTodoPage>[1],
    size = 2,
  ) {
    const out: string[][] = [];
    let after: ClosedTodoCursor | null = null;
    do {
      const page = await store.closedTodoPage(productId, filter, after, size);
      out.push(page.todos.map((t) => t.title));
      after = page.next;
    } while (after);
    return out;
  }

  it("pages newest-closed first, each row once, and says when it is done", async () => {
    const { store, product } = await closedBoard();
    expect(await pages(store, product.id)).toEqual([["five", "four"], ["three", "two"], ["one"]]);
    const all = await store.closedTodoPage(product.id, { kinds: [] }, null);
    expect(all.next).toBeNull();
    expect(all.todos).toHaveLength(5);
    expect(all.todos[0]).not.toHaveProperty("body");
  });

  it("narrows by kind, none included, and by who filed it", async () => {
    const { store, product } = await closedBoard();
    expect((await pages(store, product.id, { kinds: ["defect"] }, 10)).flat()).toEqual(["two", "one"]);
    expect((await pages(store, product.id, { kinds: ["none", "feature"] }, 10)).flat()).toEqual([
      "five",
      "four",
      "three",
    ]);
    expect((await pages(store, product.id, { kinds: ["defect"], by: ["session"] }, 10)).flat()).toEqual(["two"]);
  });

  it("counts what matches, and the panel's counts over the whole half", async () => {
    const { store, product } = await closedBoard();
    const counts = await store.closedTodoCounts(product.id, { kinds: ["defect"], by: ["unnamed"] });
    expect(counts.matching).toBe(1);
    expect(counts.kinds).toEqual({ feature: 1, defect: 2, debt: 0, proof: 0, research: 0, none: 2 });
    expect(counts.by).toEqual({ session: 2, unnamed: 3 });
    expect(counts.owners).toEqual({ none: 5 });
    expect((await store.closedTodoCounts(product.id, { kinds: [] })).matching).toBe(5);
  });

  /* The people cuts (AFK-1132): who filed it, a person or a session, and
     whose it is, yours, unowned or a person, with the names the rows carry. */
  it("narrows by who filed it and whose it is, and counts each person", async () => {
    const { store, product, made } = await closedBoard();
    const sam = { id: "p-sam", name: "Sam Okafor" };
    const jo = { id: "p-jo", name: "Jo Park" };
    const bySam = await store.createTodo(product.id, "six", { creator: "human", person: sam }, "six's body");
    await store.setTodoOwner(BY_PLATFORM, bySam.id, jo);
    await store.setTodoOwner(BY_PLATFORM, made[1].id, sam);
    await store.setTodoState(BY_PLATFORM, bySam.id, "closed");

    expect((await pages(store, product.id, { kinds: [], by: [sam.id] }, 10)).flat()).toEqual(["six"]);
    expect((await pages(store, product.id, { kinds: [], by: [sam.id, "session"] }, 10)).flat()).toEqual(["six", "four", "two"]);
    expect((await pages(store, product.id, { kinds: [], owners: [sam.id] }, 10)).flat()).toEqual(["two"]);
    expect((await pages(store, product.id, { kinds: [], owners: [jo.id, "none"] }, 10)).flat()).toEqual([
      "six",
      "five",
      "four",
      "three",
      "one",
    ]);
    expect((await pages(store, product.id, { kinds: [], by: ["session"], owners: ["none"] }, 10)).flat()).toEqual(["four"]);

    const counts = await store.closedTodoCounts(product.id, { kinds: [], by: ["session"], owners: [sam.id] });
    expect(counts.matching).toBe(1);
    expect(counts.by).toEqual({ [sam.id]: 1, session: 2, unnamed: 3 });
    expect(counts.owners).toEqual({ [jo.id]: 1, [sam.id]: 1, none: 4 });
    expect(counts.names).toEqual({ [sam.id]: "Sam Okafor", [jo.id]: "Jo Park" });
  });

  /* Todos' search and epic cut (AFK-833), applied before the cursor as the
     other cuts are, so a page is never short of what matches. */
  it("searches the ref, title and body, and narrows by epic", async () => {
    const { store, product, made } = await closedBoard();
    const words = (q: string) => ({ kinds: [], words: [q] });
    // "three's" is in the third one's body and no title.
    expect((await pages(store, product.id, words("three's"), 1)).flat()).toEqual(["three"]);
    expect((await pages(store, product.id, words(made[1].ref.toLowerCase()), 10)).flat()).toContain("two");
    expect((await store.closedTodoCounts(product.id, words("body"))).matching).toBe(5);
    expect((await store.closedTodoCounts(product.id, words("three's"))).matching).toBe(1);

    const epic = await store.createEpic({ productId: product.id, title: "Group", creatorSessionId: null });
    await store.setTodoEpic(BY_PLATFORM, made[0].id, epic.id);
    await store.setTodoEpic(BY_PLATFORM, made[2].id, epic.id);
    const inEpic = { kinds: [], epics: [epic.ref] };
    expect((await pages(store, product.id, inEpic, 1)).flat()).toEqual(["three", "one"]);
    expect((await pages(store, product.id, { kinds: [], epics: ["none"] }, 10)).flat()).toEqual([
      "five",
      "four",
      "two",
    ]);
    const counts = await store.closedTodoCounts(product.id, inEpic);
    expect(counts.matching).toBe(2);
    expect(counts.epics).toEqual({ [epic.ref]: 2, none: 3 });
  });

  it("names the open todos a search keeps", async () => {
    const { store, product } = await board();
    const a = await store.createTodo(product.id, "Alpha", BY_HUMAN, "mentions marmalade");
    await store.createTodo(product.id, "Beta", BY_HUMAN, "says nothing");
    const gone = await store.createTodo(product.id, "Gamma", BY_HUMAN, "marmalade too");
    await store.setTodoState(BY_PLATFORM, gone.id, "closed");
    expect(await store.openTodoIdsMatching(product.id, { kinds: [], words: ["marmalade"] })).toEqual([a.id]);
  });
});

describe("an epic's counts", () => {
  it("counts members and closed ones by aggregate", async () => {
    const { store, product, todo } = await board();
    const epic = await store.createEpic({ productId: product.id, title: "Group", creatorSessionId: null });
    const empty = await store.createEpic({ productId: product.id, title: "Empty", creatorSessionId: null });
    const [a, b, c] = [await todo("a"), await todo("b"), await todo("c")];
    for (const t of [a, b, c]) await store.setTodoEpic(BY_PLATFORM, t.id, epic.id);
    await store.setTodoState(BY_PLATFORM, a.id, "closed", "wont_do");
    expect(await store.epicMemberCounts([epic.id, empty.id])).toEqual({ [epic.id]: { members: 3, done: 1 } });
    expect((await store.epicsOnProduct(product.id)).map((e) => e.title)).toEqual(["Group", "Empty"]);
  });
});

describe("a session list's pages", () => {
  it("pages a scope newest first, and holds a named session whatever its age", async () => {
    const { store, product, todo } = await board();
    const t = await todo("Worked");
    const made = [];
    for (let i = 0; i < 5; i++) {
      made.push(await store.createSession("todo", t.id, `Do ${i}`, "do"));
      await pause();
    }
    const scope = { kind: "todo" as const, todoId: t.id };
    const first = await store.sessionPage(scope, { before: null, limit: 2 });
    expect(first.sessions.map((s) => s.title)).toEqual(["Do 4", "Do 3"]);
    expect(first.total).toBe(5);
    const second = await store.sessionPage(scope, { before: first.more, limit: 2 });
    expect(second.sessions.map((s) => s.title)).toEqual(["Do 2", "Do 1"]);
    const last = await store.sessionPage(scope, { before: second.more, limit: 2 });
    expect(last.sessions.map((s) => s.title)).toEqual(["Do 0"]);
    expect(last.more).toBeNull();
    // Out of scope is never in it, however it is named.
    const other = await store.createSession("product", product.id, "Explore");
    expect((await store.sessionsInScope(scope, [made[0].id, other.id])).map((s) => s.id)).toEqual([made[0].id]);
  });

  it("keeps a standing role's sessions off the explorations, and counts each place's", async () => {
    const { store, product } = await board();
    const explore = await store.createSession("product", product.id, "Explore");
    await store.createSession("product", product.id, "Wake", "ops_manager");
    const scope = { kind: "explorations" as const, products: [], clients: [] };
    const page = await store.sessionPage(scope, { before: null, limit: 10 });
    expect(page.sessions.map((s) => s.id)).toContain(explore.id);
    expect(page.sessions.some((s) => s.title === "Wake")).toBe(false);
    expect((await store.explorationCounts())[`product:${product.id}`]).toBe(1);
    expect(
      (await store.sessionPage({ kind: "role", productId: product.id, job: "ops_manager" }, { before: null, limit: 10 }))
        .sessions.map((s) => s.title),
    ).toEqual(["Wake"]);
  });
});

describe("past decks", () => {
  it("are counted by outcome in one read, empty ones included", async () => {
    const { store, product } = await board();
    const held = await store.createDeck(product.id);
    const a = await store.addSlide(held.id, { kind: "note", title: "A", line: "a" });
    await store.addSlide(held.id, { kind: "note", title: "B", line: "b" });
    await store.answerSlide(a.id, "accepted", null);
    const next = await store.createDeck(product.id);
    const [summary, older] = await store.deckSummariesFor(product.id);
    expect(summary.id).toBe(next.id);
    expect(older).toMatchObject({ id: held.id, slideCount: 2, carriedCount: 0 });
    expect(older.counts.accepted).toBe(1);
  });
});

describe("the reads across products (AFK-2129)", () => {
  const spec = (workspace: string): TerraformTargetSpec => ({ kind: "terraform", api: "stub://tfc", organization: "acme", workspace, repo: "infra", directory: "aws", credential: "token", config: null, health: null });

  it("give every product's targets and chains, by product then name, and a write shows on the next read", async () => {
    const store = openStore(TEST_DB);
    const a = await store.createProduct("Across A");
    const b = await store.createProduct("Across B");
    await store.putDeliveryTarget(b.id, "stg", spec("b-stg"));
    await store.putDeliveryTarget(a.id, "prd", spec("a-prd"));
    await store.putDeliveryTarget(a.id, "stg", spec("a-stg"));
    await store.putDeliveryChain(a.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", "0".repeat(40));
    const mine = (rows: { productId: string; name: string }[]) => rows.filter((r) => r.productId === a.id || r.productId === b.id);
    const targets = mine(await store.listAllDeliveryTargets());
    for (const p of [a, b]) {
      expect(targets.filter((t) => t.productId === p.id)).toEqual(await store.listDeliveryTargets(p.id));
    }
    expect((await store.listAllDeliveryChains()).filter((c) => c.productId === a.id)).toEqual(await store.listDeliveryChains(a.id));

    await store.removeDeliveryTarget(a.id, "prd");
    await store.putDeliveryChain(b.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }] }, "infra", "0".repeat(40));
    expect(mine(await store.listAllDeliveryTargets()).map((t) => `${t.productId === a.id ? "a" : "b"} ${t.name}`).sort()).toEqual(["a stg", "b stg"]);
    expect((await store.listAllDeliveryChains()).filter((c) => c.productId === b.id).map((c) => c.name)).toEqual(["app"]);
  });

  it("give each product's Ops policy, the one opsPolicyFor picks, parsing a body only once it changes", async () => {
    const store = openStore(TEST_DB);
    const a = await store.createProduct("Policies A");
    const b = await store.createProduct("Policies B");
    const first = await store.createDoc({ productId: a.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "a: the first");
    await pause();
    await store.createDoc({ productId: a.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "a: a second");
    await store.createDoc({ productId: a.id, roleJob: "ops_manager" }, "Ops lessons", "a: not the policy");
    await store.createDoc({ productId: b.id }, OPS_POLICY_TITLE, "b: a tree copy");
    const parsed: string[] = [];
    const parse = (content: string) => {
      if (content.startsWith("a:") || content.startsWith("b:")) parsed.push(content);
      return { words: content };
    };
    const read = async () => {
      const r = await countStatements(() => store.opsPolicyReadings(parse));
      const mine = Object.fromEntries(Object.entries(r.value).filter(([id]) => id === a.id || id === b.id).map(([id, x]) => [id, [x.meta.id, x.parsed.words]]));
      return { mine, count: r.count };
    };

    const cold = await read();
    expect(cold.mine).toEqual({ [a.id]: [first.id, "a: the first"] });
    expect((await store.opsPolicyFor(a.id))?.id).toBe(first.id);
    expect(parsed).toEqual(["a: the first"]);
    expect(cold.count).toBe(2);

    // Another document written: the metadata is read again, and no text.
    await store.createDoc({ productId: b.id }, "Notes", "b: elsewhere");
    expect((await read()).count).toBe(1);
    expect(parsed).toEqual(["a: the first"]);

    // A policy written, and one made: only their text is read, in one statement.
    await pause();
    await store.updateDoc(first.id, { content: "a: edited" });
    const later = await store.createDoc({ productId: b.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "b: its own");
    const after = await read();
    expect(after.mine).toEqual({ [a.id]: [first.id, "a: edited"], [b.id]: [later.id, "b: its own"] });
    expect(after.count).toBe(2);
    expect(parsed.sort()).toEqual(["a: edited", "a: the first", "b: its own"]);

    // Forgotten, the next miss parses every policy again.
    store.forgetOpsPolicyParses();
    await store.createDoc({ productId: b.id }, "More notes", "b: elsewhere again");
    expect((await read()).count).toBe(2);
    expect(parsed.filter((c) => c === "a: edited")).toHaveLength(2);
  });

  it("give every product whole, as listProducts does, and a new one on the next read", async () => {
    const store = openStore(TEST_DB);
    const a = await store.createProduct("Whole A");
    expect((await store.listAllProducts()).find((p) => p.id === a.id)).toEqual(await store.getProduct(a.id));
    const b = await store.createProduct("Whole B");
    expect((await store.listAllProducts()).some((p) => p.id === b.id)).toBe(true);
  });
});
