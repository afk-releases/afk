import { describe, expect, it } from "vitest";
import { publishDesign, putDesignStills } from "./store/bound/designs";
import { createDoc } from "./store/bound/docs";
import { createEpic, listEpicsForProduct, setTodoEpic } from "./store/bound/epics";
import { setTodoNeeds } from "./store/bound/needs";
import { draftAmendment } from "./store/bound/amendments";
import { createProduct, getTodo, setTodoHold } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { createTodo, setTodoState, updateTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { forgetReads } from "./read-memo";
import { expectGrowth, measure, type Measure } from "./statement-budget";
import type { AmendedDocument } from "./domain/amendments";
import { epicProgress, productEpicsFor, sessionResolver, todoEpicFor, todoFiledByFor, todoPaneFor, todoReadingsFor } from "./todo-maps";

/* AFK-205. The epic a row wears, and the yield an epic's line reads. */
describe("epic maps", () => {
  it("names each todo's epic with its home link, and skips the loose ones", async () => {
    const home = await createProduct(`Epic home ${Date.now()}`);
    const epic = await createEpic({ productId: home.id, title: "Group", label: "G" });
    const member = await setTodoEpic(BY_PLATFORM, (await createTodo(home.id, "in", BY_HUMAN)).ref, epic.ref);
    const loose = await createTodo(home.id, "out", BY_HUMAN);
    expect(await todoEpicFor([member, loose])).toEqual({
      [member.ref]: {
        ref: epic.ref,
        title: "Group",
        productId: home.id,
        label: "G",
        colour: "red",
        href: `/todos/${epic.ref}`,
        members: 1,
        done: 0,
        acceptance: null,
      },
    });
  });

  it("counts every closed member as done, won't do included", async () => {
    const home = await createProduct(`Epic yield ${Date.now()}`);
    const [a, b, c] = await Promise.all(["a", "b", "c"].map(async (t) => await createTodo(home.id, t, BY_HUMAN)));
    await setTodoState(BY_PLATFORM, a.id, "closed", "done");
    await setTodoState(BY_PLATFORM, b.id, "closed", "wont_do");
    expect(await epicProgress(await Promise.all([a, b, c].map(async (t) => (await getTodo(t.id))!)))).toEqual({
      members: 3,
      open: 1,
      done: 2,
      inFlight: 0,
    });
  });
});

/* AFK-208. What the epic pane draws, carried on the product's payload. */
describe("productEpicsFor", () => {
  /* AFK-1318 (ADR 0089): an epic owns no documents. Its pane names each
     session that filed a member, first filer first, with the plans it made;
     a draft or a record is no plan, and a person's todo names nobody. */
  it("names each session that filed a member, with its plans", async () => {
    const home = await createProduct(`Epic drawers ${Date.now()}`);
    const epic = await createEpic({ productId: home.id, title: "Drawn" });
    const first = await createSession("product", home.id, "First drew it");
    const second = await createSession("product", home.id, "Then added to it");
    const plan = await createDoc({ sessionId: first.id, plan: true }, "The plan", "…");
    await createDoc({ sessionId: first.id }, "A draft", "…");
    await createDoc({ sessionId: first.id, record: true }, "A record", "…");
    await setTodoEpic(BY_PLATFORM, (await createTodo(home.id, "first's", { creator: "agent", sessionId: first.id })).ref, epic.ref);
    await setTodoEpic(BY_PLATFORM, (await createTodo(home.id, "a person's", BY_HUMAN)).ref, epic.ref);
    await setTodoEpic(BY_PLATFORM, (await createTodo(home.id, "second's", { creator: "agent", sessionId: second.id })).ref, epic.ref);
    await setTodoEpic(BY_PLATFORM, (await createTodo(home.id, "first's again", { creator: "agent", sessionId: first.id })).ref, epic.ref);

    const [drawn] = await productEpicsFor(await listEpicsForProduct(home.id));
    expect(drawn.drawnBy).toEqual([
      expect.objectContaining({ sessionId: first.id, title: "First drew it", plans: [{ id: plan.id, title: "The plan" }], designs: [] }),
      expect.objectContaining({ sessionId: second.id, title: "Then added to it", plans: [], designs: [] }),
    ]);
  });

  /* AFK-1773: a member's row carries no words and no closure, which grew as
     the square of a chain of needs; the epic's one Place carries the union. */
  it("sends each member lean, and the closures once in the epic's Place", async () => {
    const home = await createProduct(`Epic place ${Date.now()}`);
    const epic = await createEpic({ productId: home.id, title: "Chained" });
    const [far, near, a, b] = await Promise.all(["far", "near", "a", "b"].map(async (t) => await createTodo(home.id, t, BY_HUMAN)));
    await updateTodo(BY_PLATFORM, a.id, { body: "A long body the row never draws." });
    await setTodoNeeds(BY_PLATFORM, near.id, [far.ref]);
    await setTodoNeeds(BY_PLATFORM, a.id, [near.ref]);
    await setTodoNeeds(BY_PLATFORM, b.id, [near.ref]);
    await setTodoEpic(BY_PLATFORM, a.ref, epic.ref);
    await setTodoEpic(BY_PLATFORM, b.ref, epic.ref);

    const [drawn] = await productEpicsFor(await listEpicsForProduct(home.id));
    for (const row of drawn.todos) {
      expect(row.todo).not.toHaveProperty("body");
      expect(row.placing).not.toHaveProperty("marks");
      expect(row.placing).toMatchObject({ comes: 2, blocked: false });
    }
    expect(drawn.place.count).toBe(2);
    expect(drawn.place.extra.map((n) => n.ref).sort()).toEqual([far.ref, near.ref].sort());
    // Each need is named once, by the first press that places it.
    expect(drawn.place.steps.flatMap((s) => s.with).sort()).toEqual([far.ref, near.ref].sort());
  });

  it("carries every member as a yield row, product named where it is elsewhere, and who drew it", async () => {
    const home = await createProduct(`Epic pane home ${Date.now()}`);
    const away = await createProduct(`Epic pane away ${Date.now()}`);
    const epic = await createEpic({ productId: home.id, title: "Group" });
    const open = await setTodoEpic(BY_PLATFORM, (await createTodo(home.id, "open one", BY_HUMAN)).ref, epic.ref);
    const elsewhere = await setTodoEpic(BY_PLATFORM, (await createTodo(away.id, "elsewhere", BY_HUMAN)).ref, epic.ref);
    await setTodoState(BY_PLATFORM, elsewhere.id, "closed", "done");

    const [drawn] = await productEpicsFor(await listEpicsForProduct(away.id));
    expect(drawn.ref).toBe(epic.ref);
    expect(drawn.productName).toBe(home.name);
    expect(drawn.createdBy).toBeNull();
    // A person filed both members, so nobody drew it.
    expect(drawn.drawnBy).toEqual([]);
    expect(
      drawn.todos.map((row) => ({
        ref: row.todo.ref,
        product: row.product?.name,
        href: row.href,
        line: row.line,
        live: row.live,
      })),
    ).toEqual([
      {
        ref: open.ref,
        product: home.name,
        href: `/todos/${open.ref}`,
        line: null,
        live: false,
      },
      {
        ref: elsewhere.ref,
        product: away.name,
        href: `/todos/${elsewhere.ref}`,
        line: null,
        live: false,
      },
    ]);
  });
});

/* AFK-1836. A Do or a Chat mints no ref of its own, so a byline names it by
   its todo's ref; a session at a product carries no todo ref. */
describe("a filer's todo ref", () => {
  it("names a session at a todo by its todo's ref, by either read", async () => {
    const home = await createProduct(`Filer refs ${Date.now()}`);
    const worked = await createTodo(home.id, "worked", BY_HUMAN);
    const doer = await createSession("todo", worked.id, "worked");
    const explorer = await createSession("product", home.id, "Explored");
    const byDo = await createTodo(home.id, "a Do's loose end", { creator: "agent", sessionId: doer.id });
    const byExploration = await createTodo(home.id, "an exploration's", { creator: "agent", sessionId: explorer.id });

    const filed = await todoFiledByFor([byDo, byExploration]);
    expect(filed[byDo.ref]).toMatchObject({ ref: null, todoRef: worked.ref, sessionId: doer.id });
    expect(filed[byExploration.ref]).toMatchObject({ ref: explorer.ref, todoRef: null });

    const resolve = sessionResolver();
    expect(await resolve(doer.id)).toMatchObject({ ref: null, todoRef: worked.ref });
    expect(await resolve(explorer.id)).toMatchObject({ todoRef: null });
  });
});

/* AFK-2118: the pane read each filer's plans, and each plan design's card,
   one session at a time, so its statements grew with who filed its members.
   Now it reads them all together: one, two or three filers, each with a plan
   and a plan design, cost the same. */
describe("the epic pane's Drawn by", () => {
  const manifest = (title: string) => ({ title, boards: [{ file: "a.html", title: "A", frame: "desk" as const, w: 10, h: 10 }], notes: [] });

  async function filedBy(home: { id: string }, epicRef: string, n: number) {
    const session = await createSession("product", home.id, `Filer ${n}`);
    await createDoc({ sessionId: session.id, plan: true }, `Plan ${n}`, "…");
    const { design, version } = await publishDesign({
      owner: { sessionId: session.id, plan: true },
      manifest: manifest(`Screens ${n}`),
      files: [],
      note: "v1",
      sessionId: session.id,
    });
    await putDesignStills(design.id, version, [{ board: "a.html", mediaType: "image/png", bytes: Buffer.from("png") }]);
    await setTodoEpic(BY_PLATFORM, (await createTodo(home.id, `filed by ${n}`, { creator: "agent", sessionId: session.id })).ref, epicRef);
    return { session, design };
  }

  it("reads as many statements for three filers as for one", async () => {
    const home = await createProduct(`Epic filers ${Date.now()}`);
    const epic = await createEpic({ productId: home.id, title: "Filed by many" });
    const { GET } = await import("@/app/api/epics/[id]/route");
    const read = () => GET(new Request(`http://x/api/epics/${epic.id}`), { params: Promise.resolve({ id: epic.id }) });
    const measures: Measure[] = [];
    for (let n = 1; n <= 3; n++) {
      await filedBy(home, epic.ref, n);
      // The first read warms what a process keeps; the route memoises, so each read is forgotten first.
      forgetReads();
      await read();
      forgetReads();
      measures.push(await measure(read));
    }
    expectGrowth("GET /api/epics/[id], one filer to two", measures[0], measures[1], { growth: 0 });
    expectGrowth("GET /api/epics/[id], two filers to three", measures[1], measures[2], { growth: 0 });
  });

  it("draws each filer's plans and plan designs as cards, in filing order", async () => {
    const home = await createProduct(`Epic cards ${Date.now()}`);
    const epic = await createEpic({ productId: home.id, title: "Carded" });
    const first = await filedBy(home, epic.ref, 1);
    const second = await filedBy(home, epic.ref, 2);
    const [drawn] = await productEpicsFor(await listEpicsForProduct(home.id));
    expect(drawn.drawnBy.map((d) => d.sessionId)).toEqual([first.session.id, second.session.id]);
    expect(drawn.drawnBy.map((d) => d.plans.map((p) => p.title))).toEqual([["Plan 1"], ["Plan 2"]]);
    expect(drawn.drawnBy[0].designs).toEqual([
      expect.objectContaining({
        id: first.design.id,
        title: "Screens 1",
        version: 1,
        latest: 1,
        pinned: false,
        board: { file: "a.html", title: "A", w: 10, h: 10 },
        boards: 1,
        still: expect.stringContaining(first.design.id),
      }),
    ]);
    expect(drawn.drawnBy[1].designs.map((d) => d.id)).toEqual([second.design.id]);
  });
});


/* AFK-11833. A trust todo's pane names a Working agreement where its amendment edits one; a list's reading never reads it. */
describe("a trust todo's pane", () => {
  async function trustOn(productId: string, document: AmendedDocument) {
    const ops = await createSession("product", productId, "Readiness", "ops_manager");
    const trust = await createTodo(productId, `Amends ${document}`, BY_HUMAN);
    await setTodoHold(trust.id, "trust", null, null);
    await draftAmendment({ productId, trustTodoId: trust.id, sessionId: ops.id, oldString: "a", newString: "b", replaceAll: false, document });
    return (await getTodo(trust.id))!;
  }

  it("says agreement on an ops manager's amendment on an unmanaged product, and nowhere else", async () => {
    const managed = await createProduct(`Website ${Date.now()}`);
    const unmanaged = await createProduct(`Payments ${Date.now()}`, { managed: false });
    const panes = {
      agreement: await todoPaneFor(await trustOn(unmanaged.id, "ops_manager")),
      security: await todoPaneFor(await trustOn(unmanaged.id, "security_lead")),
      ops: await todoPaneFor(await trustOn(managed.id, "ops_manager")),
    };
    expect(Object.fromEntries(Object.entries(panes).map(([name, pane]) => [name, [pane.amends ?? null, pane.agreement ?? null]]))).toEqual({
      agreement: ["ops_manager", true],
      security: ["security_lead", null],
      ops: ["ops_manager", null],
    });
    // A list's reading of the same todo carries only the document.
    const listed = await todoReadingsFor([panes.agreement.todo]);
    expect(listed[panes.agreement.todo.ref]).toMatchObject({ amends: "ops_manager" });
    expect(listed[panes.agreement.todo.ref]).not.toHaveProperty("agreement");
  });
});
