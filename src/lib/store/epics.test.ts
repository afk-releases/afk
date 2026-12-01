import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";

/**
 * Epics (AFK-205, ADR 0025): a group of todos, homed on one product, whose
 * ref comes from the counter that product's todos and explorations share.
 * Nothing about lifecycle is stored, so nothing here asserts a state.
 */
async function board() {
  const store = openStore(TEST_DB);
  const client = await store.createClient("Acme");
  await store.updateClient(client.id, { todoPrefix: "AC" });
  const home = await store.createProduct("Widget", { clientId: client.id });
  const sibling = await store.createProduct("Gadget");
  const todo = async (title: string, productId = home.id) =>
    await store.createTodo(productId, title, BY_HUMAN);
  return { store, home, sibling, todo };
}

const refs = (todos: { ref: string }[]) => todos.map((t) => t.ref);

describe("epics", () => {
  it("mints its ref on the home product's prefix, between that product's todos", async () => {
    const { store, home, todo } = await board();
    const before = await todo("before");
    const epic = await store.createEpic({ productId: home.id, title: "  A group  ", creatorSessionId: "s1" });
    const after = await todo("after");
    expect([before.ref, epic.ref, after.ref]).toEqual(["AC-1", "AC-2", "AC-3"]);
    expect(epic).toMatchObject({
      productId: home.id,
      title: "A group",
      label: null,
      body: null,
      creatorSessionId: "s1",
    });
    expect(epic.updatedAt).toBe(epic.createdAt);
    expect((await store.getEpic("ac-2"))?.id).toBe(epic.id);
    expect((await store.getEpic(epic.id))?.ref).toBe("AC-2");
    // An epic's ref is not a todo's, and a todo's is not an epic's.
    expect(await store.getTodo(epic.ref)).toBeNull();
    expect(await store.getEpic(before.ref)).toBeNull();
  });

  /* AFK-496: the information slide reports the epics the product manager
     made, across every one of its sessions, and only those since the cutoff
     — never an exploration's, nor another product's role's. */
  it("reads back the epics a product's role made, with their members, since a cutoff", async () => {
    const { store, home, sibling, todo } = await board();
    const first = await store.createSession("product", home.id, "Wake 1", "product_manager");
    const second = await store.createSession("product", home.id, "Wake 2", "product_manager");
    const exploration = await store.createSession("product", home.id, "Explore");
    const elsewhere = await store.createSession("product", sibling.id, "Their PM", "product_manager");
    const a = await store.createEpic({ productId: home.id, title: "Guest ordering", creatorSessionId: first.id });
    // Homed on the sibling, made by this product's role: still this role's.
    const b = await store.createEpic({ productId: sibling.id, title: "Comps", creatorSessionId: second.id });
    await store.createEpic({ productId: home.id, title: "Drawn", creatorSessionId: exploration.id });
    await store.createEpic({ productId: sibling.id, title: "Not ours", creatorSessionId: elsewhere.id });
    const slice = await todo("Slice 1");
    await store.setTodoEpic(BY_PLATFORM, slice.id, a.id);

    const made = await store.epicsMadeByRole(home.id, "product_manager", null);
    expect(made.map((m) => m.epic.ref)).toEqual([a.ref, b.ref]);
    expect(made[0]!.members.map((t) => t.ref)).toEqual([slice.ref]);
    expect(await store.epicsMadeByRole(home.id, "product_manager", "2000-01-01T00:00:00.000Z")).toHaveLength(2);
    expect((await store.epicsMadeByRole(home.id, "product_manager", b.createdAt)).map((m) => m.epic.ref)).not.toContain(
      b.ref,
    );
    expect(await store.epicsMadeByRole(home.id, "ux_manager", null)).toEqual([]);
  });

  it("refuses a missing title, an over-long label and an unknown product", async () => {
    const { store, home } = await board();
    await expect(async () => await store.createEpic({ productId: home.id, title: "  " })).rejects.toThrow(/needs a title/);
    await expect(async () =>
      await store.createEpic({ productId: home.id, title: "x", label: "a label far too long to be a pill" }),
    ).rejects.toThrow(/at most 24/);
    await expect(async () => await store.createEpic({ productId: "nope", title: "x" })).rejects.toThrow(/no product/);
  });

  it("updates its words, moving updated_at only when something differs", async () => {
    const { store, home } = await board();
    const epic = await store.createEpic({ productId: home.id, title: "t", label: "L", body: "b" });
    expect((await store.updateEpic(epic.ref, { title: "t" }))?.updatedAt).toBe(epic.createdAt);
    const next = (await store.updateEpic(epic.ref, { label: "  ", body: null, title: "u" }))!;
    expect(next).toMatchObject({ title: "u", label: null, body: null });
    expect(next.updatedAt >= epic.updatedAt).toBe(true);
    expect(await store.updateEpic("AC-999", { title: "x" })).toBeNull();
  });

  /* AFK-375: what done looks like for every member with none of its own —
     the product manager's own write, never moving updated_at since it is
     not the epic's own words. */
  it("writes acceptance criteria, clearing on empty text, without moving updated_at", async () => {
    const { store, home } = await board();
    const epic = await store.createEpic({ productId: home.id, title: "t" });
    expect(epic.acceptance).toBeNull();
    const written = (await store.setEpicAcceptance(epic.ref, "Every member prints a receipt"))!;
    expect(written.acceptance).toBe("Every member prints a receipt");
    expect(written.updatedAt).toBe(epic.updatedAt);
    const cleared = (await store.setEpicAcceptance(epic.ref, "  "))!;
    expect(cleared.acceptance).toBeNull();
    expect(await store.setEpicAcceptance("AC-999", "x")).toBeNull();
  });

  it("holds a todo in at most one epic, across products, and lets it leave", async () => {
    const { store, home, sibling, todo } = await board();
    const a = await store.createEpic({ productId: home.id, title: "a" });
    const b = await store.createEpic({ productId: home.id, title: "b" });
    const mine = await todo("mine");
    const theirs = await todo("theirs", sibling.id);
    const joined = await store.setTodoEpic(BY_PLATFORM, mine.ref, a.ref);
    expect(joined.epicId).toBe(a.id);
    // Membership is not the todo's text.
    expect(joined.updatedAt).toBe(mine.updatedAt);
    await store.setTodoEpic(BY_PLATFORM, theirs.id, a.id);
    expect(refs((await store.getEpicWithMembers(a.ref))!.members)).toEqual([theirs.ref, mine.ref]);
    await store.setTodoEpic(BY_PLATFORM, mine.ref, b.ref);
    expect(refs((await store.getEpicWithMembers(a.ref))!.members)).toEqual([theirs.ref]);
    expect((await store.setTodoEpic(BY_PLATFORM, mine.ref, null)).epicId).toBeNull();
  });

  it("refuses an unknown epic, and says so when the ref is a todo's", async () => {
    const { store, todo } = await board();
    const [a, b] = [await todo("a"), await todo("b")];
    await expect(async () => await store.setTodoEpic(BY_PLATFORM, a.ref, b.ref)).rejects.toThrow(`${b.ref} is a todo, not an epic`);
    await expect(async () => await store.setTodoEpic(BY_PLATFORM, a.ref, "AC-999")).rejects.toThrow(/no epic AC-999/);
    await expect(async () => await store.setTodoEpic(BY_PLATFORM, "AC-999", null)).rejects.toThrow(/no todo AC-999/);
  });

  it("lists the epics homed on a product and those with a member on it, members in list order", async () => {
    const { store, home, sibling, todo } = await board();
    const homed = await store.createEpic({ productId: home.id, title: "homed" });
    const foreign = await store.createEpic({ productId: sibling.id, title: "foreign" });
    await store.createEpic({ productId: sibling.id, title: "elsewhere only" });
    const [x, y] = [await todo("x"), await todo("y")];
    const there = await todo("there", sibling.id);
    await store.setTodoEpic(BY_PLATFORM, x.ref, homed.ref);
    await store.setTodoEpic(BY_PLATFORM, y.ref, homed.ref);
    await store.setTodoEpic(BY_PLATFORM, there.ref, foreign.ref);
    await store.setTodoEpic(BY_PLATFORM, (await todo("here")).ref, foreign.ref);
    await store.setTodoState(BY_PLATFORM, x.id, "closed");

    const listed = await store.listEpicsForProduct(home.id);
    expect(listed.map((e) => e.epic.title)).toEqual(["homed", "foreign"]);
    expect(refs(listed[0].members)).toEqual([y.ref, x.ref]);
    // A foreign epic carries every member, wherever it sits.
    expect(listed[1].members).toHaveLength(2);
    expect((await store.listEpicsForProduct(sibling.id)).map((e) => e.epic.title)).toEqual([
      "foreign",
      "elsewhere only",
    ]);
  });

  /* AFK-296: the other fact read off a session's own events — is it holding a
     loose end it took over, with no card to the user since? */
  describe("a finding an origin took over", () => {
    const CARD = "mcp__harness__ask_questions";

    it("holds nothing until one is taken, and is cleared by any question card", async () => {
      const { store, home } = await board();
      const origin = await store.createSession("product", home.id, "Drew it");
      expect(await store.holdsTakenFinding(origin.id, CARD)).toBe(false);

      await store.appendSessionEvent(origin.id, "finding_taken", { todo: "AC-1", questions: ["Q"] });
      expect(await store.holdsTakenFinding(origin.id, CARD)).toBe(true);

      // A card of any kind clears it: the user seeing the finding is what
      // makes it safe, whatever they then answer.
      await store.appendSessionEvent(origin.id, "permission_request", { toolName: CARD });
      expect(await store.holdsTakenFinding(origin.id, CARD)).toBe(false);
    });

    it("is held again by a finding taken after the card", async () => {
      const { store, home } = await board();
      const origin = await store.createSession("product", home.id, "Drew it");
      await store.appendSessionEvent(origin.id, "finding_taken", { todo: "AC-1", questions: ["Q"] });
      await store.appendSessionEvent(origin.id, "permission_request", { toolName: CARD });
      await store.appendSessionEvent(origin.id, "finding_taken", { todo: "AC-2", questions: ["R"] });
      expect(await store.holdsTakenFinding(origin.id, CARD)).toBe(true);
    });

    it("is not cleared by a card that is not a question", async () => {
      const { store, home } = await board();
      const origin = await store.createSession("product", home.id, "Drew it");
      await store.appendSessionEvent(origin.id, "finding_taken", { todo: "AC-1", questions: ["Q"] });
      await store.appendSessionEvent(origin.id, "permission_request", { toolName: "Bash" });
      expect(await store.holdsTakenFinding(origin.id, CARD)).toBe(true);
    });

    // AFK-304: the Inbox reads every session by the guard's own rule.
    it("lists each session holding one by the same rule, with what it took", async () => {
      const { store, home } = await board();
      const holding = await store.createSession("product", home.id, "Held it");
      const carded = await store.createSession("product", home.id, "Carded it");
      const discharged = await store.createSession("product", home.id, "Filed it");
      await store.appendSessionEvent(holding.id, "finding_taken", { todo: "AC-1", questions: ["Q", "Q2"] });
      await store.appendSessionEvent(carded.id, "finding_taken", { todo: "AC-2", questions: ["R"] });
      await store.appendSessionEvent(carded.id, "permission_request", { toolName: CARD });
      await store.appendSessionEvent(discharged.id, "finding_taken", { todo: "AC-3", questions: ["S"] });
      await store.appendSessionEvent(discharged.id, "finding_discharged", { tool: "mcp__harness__update_todo" });

      const held = await store.listHeldFindings(CARD);
      const ours = held.filter((f) => [holding.id, carded.id, discharged.id].includes(f.sessionId));
      expect(ours.map(({ sessionId, todo, questions }) => ({ sessionId, todo, questions }))).toEqual([
        { sessionId: holding.id, todo: "AC-1", questions: ["Q", "Q2"] },
      ]);
      for (const f of ours) expect(await store.holdsTakenFinding(f.sessionId, CARD)).toBe(true);
    });

    // AFK-344: a product manager has no card for this — it files or declines
    // on the answer itself — so a `finding_discharged` event clears it too.
    it("is also cleared by a finding_discharged event, with no card at all", async () => {
      const { store, home } = await board();
      const origin = await store.createSession("product", home.id, "Product manager");
      await store.appendSessionEvent(origin.id, "finding_taken", { todo: "AC-1", questions: ["Q"] });
      expect(await store.holdsTakenFinding(origin.id, CARD)).toBe(true);

      await store.appendSessionEvent(origin.id, "finding_discharged", { tool: "mcp__harness__add_todo" });
      expect(await store.holdsTakenFinding(origin.id, CARD)).toBe(false);
    });
  });

  it("goes with its home product, and going leaves its members ungrouped", async () => {
    const driver = await pgliteDriver(undefined, { pooled: true });
    await runPgMigrations(driver);
    await driver.exec(`
      INSERT INTO products (id, name, slug, client_id) VALUES ('p1', 'One', 'one', 'personal'), ('p2', 'Two', 'two', 'personal');
      INSERT INTO epics (id, ref, product_id, title) VALUES ('e1', 'TODO-1', 'p2', 'doomed');
      INSERT INTO todos (id, ref, product_id, title, epic_id) VALUES ('t1', 'TODO-2', 'p1', 'mine', 'e1');
    `);
    await driver.exec("DELETE FROM products WHERE id = 'p2'");
    expect((await driver.query("SELECT COUNT(*)::int AS n FROM epics", [])).rows[0]).toEqual({ n: 0 });
    expect((await driver.query("SELECT epic_id FROM todos WHERE id = 't1'", [])).rows[0]).toEqual({ epic_id: null });
  });
});

/* AFK-617: an epic's colour is assigned once by `pickEpicColour` over the
   live epics — its product's first, then every product's — and stored. */
describe("an epic's colour", () => {
  it("is the one fewest of its product's live epics wear, then fewest anywhere", async () => {
    const { store, home, sibling, todo } = await board();
    const live = async (productId: string) => {
      const e = await store.createEpic({ productId, title: "e" });
      await store.setTodoEpic(BY_PLATFORM, (await todo("member", productId)).id, e.id);
      return e;
    };
    expect((await live(sibling.id)).colour).toBe("red");
    // Red is free on home but worn on the sibling.
    expect((await live(home.id)).colour).toBe("petrol");
    expect((await live(home.id)).colour).toBe("yellow");
    // A dead epic counts for nothing: this one's member closes.
    const dead = await store.createEpic({ productId: home.id, title: "dead" });
    expect(dead.colour).toBe("indigo");
    const m = await todo("closing");
    await store.setTodoEpic(BY_PLATFORM, m.id, dead.id);
    await store.setTodoState(BY_PLATFORM, m.id, "closed");
    expect((await store.createEpic({ productId: home.id, title: "next" })).colour).toBe("indigo");
  });

  it("never moves when another epic opens or closes", async () => {
    const { store, home, todo } = await board();
    const e = await store.createEpic({ productId: home.id, title: "e" });
    const m = await todo("member");
    await store.setTodoEpic(BY_PLATFORM, m.id, e.id);
    await store.setTodoState(BY_PLATFORM, m.id, "closed");
    await store.createEpic({ productId: home.id, title: "f" });
    expect((await store.getEpic(e.id))?.colour).toBe("red");
  });

  it("is a person's to change, on the ring and nowhere else", async () => {
    const { store, home } = await board();
    const e = await store.createEpic({ productId: home.id, title: "e" });
    const moved = await store.updateEpic(e.id, { colour: "olive" });
    expect(moved?.colour).toBe("olive");
    await expect(async () => await store.updateEpic(e.id, { colour: "peach" })).rejects.toThrow(/no epic colour/);
    expect((await store.getEpic(e.id))?.colour).toBe("olive");
  });

  it("names the other live epics on its product, for the swatches", async () => {
    const { store, home, sibling, todo } = await board();
    const a = await store.createEpic({ productId: home.id, title: "a" });
    await store.setTodoEpic(BY_PLATFORM, (await todo("m")).id, a.id);
    await store.createEpic({ productId: home.id, title: "empty" });
    const b = await store.createEpic({ productId: sibling.id, title: "b" });
    await store.setTodoEpic(BY_PLATFORM, (await todo("n", sibling.id)).id, b.id);
    expect((await store.liveEpicsOn(home.id)).map((e) => e.id)).toEqual([a.id]);
  });
});
