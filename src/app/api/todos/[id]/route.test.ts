import { describe, expect, it } from "vitest";
import { addTodoNeed, needsOf } from "@/lib/store/bound/needs";
import { signInPerson } from "@/lib/store/bound/people";
import { createProduct, getTodo, setTodoOnActivity } from "@/lib/store/bound/products";
import { listPlacements } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { todoHistoryPage } from "@/lib/store/bound/todo-history";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { PERSON_HEADER } from "@/lib/sign-in";
import { randomUUID } from "node:crypto";
import { alone, queue, rowKeyOf } from "@/lib/order-testing";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { PATCH } from "./route";
import { POST as bulk } from "../bulk/route";

/**
 * PATCH /api/todos/[id] refuses a bad field before it writes anything
 * (AFK-1114): a request with several fields, one of them bad, leaves the
 * todo exactly as it was.
 */
async function patch(ref: string, body: object, headers: Record<string, string> = {}) {
  const res = await PATCH(
    new Request(`http://x/api/todos/${ref}`, { method: "PATCH", body: JSON.stringify(body), headers }),
    { params: Promise.resolve({ id: ref }) },
  );
  return { status: res.status, data: await res.json() };
}

async function todo() {
  const product = await createProduct(`Patch ${Math.random().toString(36).slice(2)}`);
  return { product, todo: await createTodo(product.id, "As it was", BY_HUMAN) };
}

describe("PATCH /api/todos/[id]", () => {
  it("names the person who closes, reopens and closes again in the todo's history (AFK-3142)", async () => {
    const { todo: t } = await todo();
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const as = { [PERSON_HEADER]: `person:${ada.id}` };
    for (const state of ["closed", "open", "closed"]) expect((await patch(t.ref, { state, outcome: "done" }, as)).status).toBe(200);
    const states = (await todoHistoryPage(t.id)).entries.filter((e) => e.field === "state");
    expect(states.map((e) => (e.after as { state: string }).state)).toEqual(["closed", "open", "closed"]);
    for (const e of states) expect(e.by).toEqual({ kind: "person", id: ada.id, name: "Ada Lovelace" });
  });

  it("stops a todo a person reopens, here and on the selection bar, naming them (AFK-5676)", async () => {
    const { product, todo: t } = await todo();
    const other = await createTodo(product.id, "Reopened in bulk", BY_HUMAN);
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const as = { [PERSON_HEADER]: `person:${ada.id}` };
    expect((await patch(t.ref, { state: "closed", outcome: "done" }, as)).status).toBe(200);
    expect((await patch(t.ref, { state: "open" }, as)).status).toBe(200);
    expect((await lifts({ ids: [other.ref], state: "closed", outcome: "done" }, as)).status).toBe(200);
    expect((await lifts({ ids: [other.ref], state: "open" }, as)).status).toBe(200);
    for (const id of [t.id, other.id]) {
      const after = (await getTodo(id))!;
      expect(after.state).toBe("open");
      expect(after.stoppedAt).not.toBeNull();
      expect(after.stoppedBy).toEqual({ id: ada.id, name: "Ada Lovelace" });
    }
  });

  it("refuses a kind, which afk reads and nobody sets, and writes nothing (AFK-3404)", async () => {
    const { todo: t } = await todo();
    const before = (await getTodo(t.id))!;
    const { status, data } = await patch(t.ref, { title: "Changed", body: "new body", iced: true, kind: "defect" });
    expect(status).toBe(400);
    expect(data.error).toBe("afk reads a todo's kind from its text; nobody sets it");
    const after = (await getTodo(t.id))!;
    expect(after).toMatchObject({ title: "As it was", body: before.body, icedAt: null, kind: before.kind });
  });

  it("refuses an unknown state, and writes nothing", async () => {
    const { todo: t } = await todo();
    const { status, data } = await patch(t.ref, { title: "Changed", state: "done" });
    expect(status).toBe(400);
    expect(data.error).toBe("state is open or closed");
    expect((await getTodo(t.id))!).toMatchObject({ title: "As it was", state: "open" });
  });

  it("writes nothing when awaits is anything but null", async () => {
    const { todo: t } = await todo();
    const { status } = await patch(t.ref, { title: "Changed", state: "closed", awaits: { written: "later" } });
    expect(status).toBe(400);
    expect((await getTodo(t.id))!).toMatchObject({ title: "As it was", state: "open" });
  });

  it("writes nothing when Won't do on an open ask has no reason", async () => {
    const { product } = await todo();
    const filer = await createSession("product", product.id, "Ops manager", "ops_manager");
    const { hold: ask } = await fileHold({
      productId: product.id,
      hold: "ask",
      title: "Take a test tap",
      body: "The till's card reader needs a real tap.",
      action: null,
      steps: [{ text: "Tap the test card" }],
      check: null,
      working: { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" },
      filedBy: { creator: "agent", sessionId: filer.id },
      forTodos: [],
    });
    const { status } = await patch(ask.ref, { title: "Changed", state: "closed", outcome: "wont_do" });
    expect(status).toBe(400);
    expect((await getTodo(ask.id))!).toMatchObject({ title: "Take a test tap", state: "open" });
  });

  it("writes every field of a good request, and never its title or body (TODO-73)", async () => {
    const { todo: t } = await todo();
    const before = (await getTodo(t.id))!;
    const { status } = await patch(t.ref, { title: "Changed", body: "new body", iced: true });
    expect(status).toBe(200);
    const after = (await getTodo(t.id))!;
    expect(after).toMatchObject({ title: "As it was", body: before.body });
    expect(after.icedAt).not.toBeNull();
  });

  /* AFK-1375: an incident is in the order wherever its row is, so marking one brings its outside needs. */
  it("brings a todo's outside needs into the order when it is marked an incident", async () => {
    const { product, todo: t } = await todo();
    const need = await alone(product.id, "The need");
    await addTodoNeed(BY_PLATFORM, t.id, need.id);
    expect((await patch(t.ref, { incident: "prd returns 502" })).status).toBe(200);
    const placed = (await listPlacements([product.id])).filter((p) => p.position !== null).map((p) => p.key);
    expect(placed).toEqual([rowKeyOf(need)]);
  });
});

/** A todo a person took off Activity, so stopped by them (AFK-1271). */
async function stopped(productId: string, title: string, by: { id: string; name: string } | null) {
  const t = await createTodo(productId, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, t.id, true);
  await setTodoOnActivity(BY_PLATFORM, t.id, false, by);
  return (await getTodo(t.id))!;
}

async function lifts(body: object, headers: Record<string, string> = {}) {
  const res = await bulk(new Request("http://x/api/todos/bulk", { method: "POST", body: JSON.stringify(body), headers }));
  return { status: res.status, data: await res.json() };
}

async function askOn(productId: string) {
  const filer = await createSession("product", productId, "Ops manager", "ops_manager");
  const { hold } = await fileHold({
    productId,
    hold: "ask",
    title: "Take a test tap",
    body: "The till's card reader needs a real tap.",
    action: null,
    steps: [{ text: "Tap the test card" }],
    check: null,
    working: { wall: "physical", platform: "The spare iPhone", why: "a hand on the device", tried: "no route reaches a hand" },
    filedBy: { creator: "agent", sessionId: filer.id },
    forTodos: [],
  });
  return hold;
}

/* AFK-5674: a person lifts a stop without starting a Do. */
describe("stopped: false, Lift the stop", () => {
  it("clears the stop and nothing else: the filing place, upkeep's order, the needs stay, and no Do starts", async () => {
    const { product } = await todo();
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const t = await stopped(product.id, "Stopped by Ada", { id: ada.id, name: "Ada Lovelace" });
    await queue([t.id]);
    const need = await createTodo(product.id, "Its need", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, t.id, need.id);
    const before = (await getTodo(t.id))!;
    expect(before.stoppedAt).not.toBeNull();
    expect(before.upkeepPosition).not.toBeNull();

    const { status, data } = await patch(t.ref, { stopped: false }, { [PERSON_HEADER]: `person:${ada.id}` });
    expect(status).toBe(200);
    expect(data.todo).toMatchObject({ stoppedAt: null, stoppedBy: null });
    const after = (await getTodo(t.id))!;
    expect(after).toMatchObject({
      stoppedAt: null,
      stoppedBy: null,
      onActivityAt: null,
      rankedAt: before.rankedAt,
      createdAt: before.createdAt,
      upkeepPosition: before.upkeepPosition,
      state: "open",
    });
    expect((await needsOf(t.id)).needs.map((n) => n.ref)).toEqual([need.ref]);
  });

  it("leaves a Start or a close already written as it is", async () => {
    const { product } = await todo();
    const started = await stopped(product.id, "Started meanwhile", null);
    await setTodoOnActivity(BY_PLATFORM, started.id, true);
    const onAt = (await getTodo(started.id))!.onActivityAt;
    expect((await patch(started.ref, { stopped: false })).status).toBe(200);
    expect((await getTodo(started.id))!).toMatchObject({ onActivityAt: onAt, stoppedAt: null });

    const closed = await stopped(product.id, "Closed meanwhile", null);
    expect((await patch(closed.ref, { state: "closed", outcome: "done" })).status).toBe(200);
    const was = (await getTodo(closed.id))!;
    expect((await patch(closed.ref, { stopped: false })).status).toBe(200);
    expect((await getTodo(closed.id))!).toMatchObject({ state: "closed", closedAt: was.closedAt });
  });

  it("refuses an ask, and anything but false, writing nothing", async () => {
    const { product, todo: t } = await todo();
    const ask = await askOn(product.id);
    const refused = await patch(ask.ref, { stopped: false });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toContain("no stop to lift");
    const bad = await patch(t.ref, { stopped: true, iced: true });
    expect(bad.status).toBe(400);
    expect((await getTodo(t.id))!.icedAt).toBeNull();
  });

  it("lifts several in one request, skipping one no longer stopped, and refuses a hold among them", async () => {
    const { product } = await todo();
    const a = await stopped(product.id, "First", null);
    const b = await stopped(product.id, "Second", null);
    const c = await createTodo(product.id, "Never stopped", BY_HUMAN);
    const { status } = await lifts({ ids: [a.ref, b.ref, c.ref], stopped: false });
    expect(status).toBe(200);
    for (const id of [a.id, b.id, c.id]) expect((await getTodo(id))!).toMatchObject({ stoppedAt: null, onActivityAt: null });

    const d = await stopped(product.id, "Third", null);
    const ask = await askOn(product.id);
    const refused = await lifts({ ids: [d.ref, ask.ref], stopped: false });
    expect(refused.status).toBe(409);
    expect((await getTodo(d.id))!.stoppedAt).not.toBeNull();
  });
});

/* AFK-7224: Done, Decline or reopening an ask or a trust todo answers an Inbox item, which a proof's steps never do. */
describe("a proof's steps on an ask or a trust todo", () => {
  const steps = { [PERSON_HEADER]: "driver:steps:stg.example.test" };
  const trustOn = async (productId: string) =>
    (await fileHold({ productId, hold: "trust", title: "Fewer at once", body: "x", action: null, check: null, filedBy: { creator: "agent", sessionId: null }, forTodos: [] })).hold;

  it("are refused Done, Decline and reopening on the ask pane's route, and the todo stays as it was", async () => {
    const { product } = await todo();
    const ask = await askOn(product.id);
    const trust = await trustOn(product.id);
    for (const [held, body] of [
      [ask, { state: "closed", outcome: "done" }],
      [ask, { state: "closed", outcome: "done", anyway: true }],
      [ask, { state: "closed", outcome: "wont_do", reason: "not now" }],
      [trust, { state: "closed", outcome: "done" }],
      [trust, { state: "closed", outcome: "wont_do" }],
    ] as const) {
      const { status, data } = await patch(held.ref, body, steps);
      expect([held.ref, body, status]).toEqual([held.ref, body, 403]);
      expect(data.error).toMatch(/answers an Inbox item, a person's press alone, never a proof's steps/);
      expect((await getTodo(held.id))!.state).toBe("open");
    }
  });

  it("are refused reopening a closed ask", async () => {
    const { product } = await todo();
    const ask = await askOn(product.id);
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    expect((await patch(ask.ref, { state: "closed", outcome: "done" }, { [PERSON_HEADER]: `person:${ada.id}` })).status).toBe(200);
    expect((await patch(ask.ref, { state: "open" }, steps)).status).toBe(403);
    expect((await getTodo(ask.id))!.state).toBe("closed");
  });

  it("are refused it in a selection too, which writes none of its rows", async () => {
    const { product, todo: plain } = await todo();
    const ask = await askOn(product.id);
    const { status } = await lifts({ ids: [plain.ref, ask.ref], state: "closed", outcome: "done" }, steps);
    expect(status).toBe(403);
    expect([(await getTodo(plain.id))!.state, (await getTodo(ask.id))!.state]).toEqual(["open", "open"]);
  });

  it("still close any other todo, and another driver's press on an ask is as it was", async () => {
    const { product, todo: plain } = await todo();
    expect((await patch(plain.ref, { state: "closed", outcome: "done" }, steps)).status).toBe(200);
    const ask = await askOn(product.id);
    expect((await patch(ask.ref, { iced: false }, steps)).status).toBe(200);
    expect((await patch(ask.ref, { state: "closed", outcome: "done" }, { [PERSON_HEADER]: "driver:stg.example.test" })).status).toBe(200);
  });
});

/* AFK-9601: Proof session, a proof's steps on a staging board's fixture items, answers an ask's Done or Decline alone. */
describe("Proof session on an ask or a trust todo", () => {
  const trustOn = async (productId: string) =>
    (await fileHold({ productId, hold: "trust", title: "Fewer at once", body: "x", action: null, check: null, filedBy: { creator: "agent", sessionId: null }, forTodos: [] })).hold;
  const proofSession = async () => {
    const p = await signInPerson({ issuer: "afk:fixture", subject: "proof-session", name: "Proof session" });
    return { [PERSON_HEADER]: `person:${p.id}`, "x-afk-pressed-by": "AFK-9601" };
  };

  it("declines an ask, recorded as its own, and leaves it unowned", async () => {
    const { product } = await todo();
    const ask = await askOn(product.id);
    const { status } = await patch(ask.ref, { state: "closed", outcome: "wont_do", reason: "a fixture's" }, await proofSession());
    expect(status).toBe(200);
    const closed = (await getTodo(ask.id))!;
    expect(closed.state).toBe("closed");
    expect(closed.owner).toBeNull();
    const states = (await todoHistoryPage(ask.id)).entries.filter((e) => e.field === "state");
    expect(states[0].by).toMatchObject({ kind: "person", name: "Proof session" });
  });

  it("is refused a trust todo's Done, Decline and reopening", async () => {
    const { product } = await todo();
    const trust = await trustOn(product.id);
    for (const body of [{ state: "closed", outcome: "done" }, { state: "closed", outcome: "wont_do" }]) {
      const { status, data } = await patch(trust.ref, body, await proofSession());
      expect([body, status]).toEqual([body, 403]);
      expect(data.error).toMatch(/trust is accepted only through its Amendment, never by Proof session/);
    }
    expect((await getTodo(trust.id))!.state).toBe("open");
  });

  it("records any other change the steps make on this route as nobody's, as before", async () => {
    const { todo: plain } = await todo();
    expect((await patch(plain.ref, { state: "closed", outcome: "done" }, await proofSession())).status).toBe(200);
    const states = (await todoHistoryPage(plain.id)).entries.filter((e) => e.field === "state");
    expect(states[0].by).not.toMatchObject({ kind: "person", name: "Proof session" });
  });
});
