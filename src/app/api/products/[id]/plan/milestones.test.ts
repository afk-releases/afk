import { byPerson, bySession } from "@/lib/domain/todos";
import { freshenSchedule } from "@/lib/schedule-kept";
import { describe, expect, it, vi } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { deferQuestion } from "@/lib/store/bound/deferred-questions";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getTodo, setProductRole, setTodoIced, setTodoOnActivity } from "@/lib/store/bound/products";
import { setMilestone, setPace } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { localCeiling, setLocalCeiling } from "@/lib/capacity";
import { epicKey } from "@/lib/order";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { MilestoneLine, MilestoneStanding } from "@/lib/milestones";
import { GET, POST } from "./route";
import { GET as getTodoAnswer, PATCH } from "../../../todos/[id]/route";

vi.mock("@/lib/ready-sweep", async (actual) => ({ ...(await actual<typeof import("@/lib/ready-sweep")>()), tick: async () => {}, nudgeTick: () => {} }));

/**
 * A milestone's page read (AFK-2676, AFK-2905): a todo marked a milestone,
 * and the count of everything under it down the needs graph. Since AFK-3591
 * the Roadmap draws no strip: a milestone is a row of the order, and this
 * read serves its page alone.
 */
type Strip = { milestones: MilestoneLine[]; slug: string; standing?: MilestoneStanding | null; error?: string };

async function strip(productId: string, headers?: Record<string, string>, standing?: string): Promise<Strip> {
  const url = `http://x/api/products/${productId}/plan?milestones${standing ? `&standing=${standing}` : ""}`;
  // The kept schedule once it has caught up with the writes before it (AFK-5094), as the look after their nudge reads it.
  await freshenSchedule();
  const res = await GET(new Request(url, { headers }), { params: Promise.resolve({ id: productId }) });
  return (await res.json()) as Strip;
}

async function post(productId: string, body: object) {
  const res = await POST(new Request(`http://x/api/products/${productId}/plan`, { method: "POST", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: productId }),
  });
  return { status: res.status, data: (await res.json()) as Strip };
}

/** A todo in an epic of its own on that product, the epic placed there: a todo in line on another product. */
async function inLine(productId: string, title: string) {
  const t = await createTodo(productId, title, BY_HUMAN);
  const e = await createEpic({ productId, title: `${title}'s epic` });
  await setTodoEpic(BY_PLATFORM, t.id, e.id);
  const res = await POST(new Request(`http://x/api/products/${productId}/plan`, { method: "POST", body: JSON.stringify({ place: epicKey(e.id) }) }), {
    params: Promise.resolve({ id: productId }),
  });
  expect(res.status).toBe(200);
  return { t, e };
}

async function mark(id: string, milestone: unknown) {
  const res = await PATCH(new Request(`http://x/api/todos/${id}`, { method: "PATCH", body: JSON.stringify({ milestone }) }), {
    params: Promise.resolve({ id }),
  });
  return { status: res.status, data: (await res.json()) as { todo?: { milestoneAt: string | null }; error?: string } };
}

const product = async (name: string) => await createProduct(`${name} ${Math.random().toString(36).slice(2)}`);

describe("the Milestones strip", () => {
  it("counts what's left under a milestone, a won't-do among it but nothing below one, and names what starts next", async () => {
    const p = await product("Milestones");
    const other = await product("Elsewhere");
    const milestone = await createTodo(p.id, "The shop takes its first order", BY_HUMAN);
    const open = await createTodo(p.id, "Card payments", BY_HUMAN);
    const done = await createTodo(p.id, "Mail from the domain", BY_HUMAN);
    const underDone = await createTodo(p.id, "The domain's records", BY_HUMAN);
    const dropped = await createTodo(p.id, "A second gateway", BY_HUMAN);
    const belowDropped = await createTodo(p.id, "The second gateway's keys", BY_HUMAN);
    const { t: theirs } = await inLine(other.id, "The relay lends its mail");
    for (const need of [open, done, dropped]) await addTodoNeed(BY_PLATFORM, milestone.id, need.id);
    await addTodoNeed(BY_PLATFORM, done.id, underDone.id);
    await addTodoNeed(BY_PLATFORM, dropped.id, belowDropped.id);
    await addTodoNeed(BY_PLATFORM, open.id, theirs.id);
    expect((await strip(p.id)).milestones).toEqual([]);
    // Marked before its needs close, so their closing counts since it became one (AFK-13313).
    expect((await mark(milestone.id, true)).data.todo?.milestoneAt).not.toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    await setTodoState(BY_PLATFORM, underDone.id, "closed", "done");
    await setTodoState(BY_PLATFORM, done.id, "closed", "done");
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    await setTodoOnActivity(BY_PLATFORM, open.id, true);
    const opsManager = await createSession("product", p.id, "Ops manager", "ops_manager");
    await fileHold({
      productId: p.id,
      hold: "ask",
      title: "Tap the card",
      body: "A real tap.",
      action: null,
      steps: [{ text: "Tap the test card" }],
      check: null,
      working: { wall: "physical", platform: "The till", why: "a hand", tried: "nothing reaches a hand" },
      filedBy: { creator: "agent", sessionId: opsManager.id },
      forTodos: [open.ref],
    });

    const [line] = (await strip(p.id)).milestones;
    // open, dropped and theirs are left; done and underDone closed; the ask is counted apart;
    // belowDropped isn't needed by anything any more (AFK-2905).
    expect(line).toMatchObject({ ref: milestone.ref, left: 3, inFlight: 1, asks: 1, questions: 0 });
    expect(line.movement).toMatchObject({ closed: 2 });
    expect(line).not.toHaveProperty("joined");
    expect((await strip(p.id, undefined, milestone.ref)).standing?.apart.map((r) => r.title)).toEqual(["Tap the card"]);
    // Nothing on its own product is in line, so the other product's is named.
    expect(line.next).toEqual({ ref: theirs.ref, title: theirs.title, product: other.name });
  });

  it("lists milestones oldest filed first, and a closed one comes back on a reopen (AFK-3591)", async () => {
    const p = await product("Order");
    const [a, b, c] = [await createTodo(p.id, "a", BY_HUMAN), await createTodo(p.id, "b", BY_HUMAN), await createTodo(p.id, "c", BY_HUMAN)];
    for (const t of [c, a, b]) await mark(t.id, true);
    const order = async () => (await strip(p.id)).milestones.map((m) => m.ref);
    expect(await order()).toEqual([a.ref, b.ref, c.ref]);

    await setTodoState(BY_PLATFORM, b.id, "closed", "done");
    expect(await order()).toEqual([a.ref, c.ref]);
    await setTodoState(BY_PLATFORM, b.id, "open");
    expect(await order()).toEqual([a.ref, b.ref, c.ref]);

    // Clearing the mark takes it off.
    await mark(b.id, false);
    expect(await order()).toEqual([a.ref, c.ref]);
    expect((await getTodo(b.id))?.milestoneAt).toBeNull();
  });

  it("answers the mark as milestoneAt alone, and refuses a mark that is not true or false (AFK-3599)", async () => {
    const p = await product("Marks");
    const t = await createTodo(p.id, "The shop opens", BY_HUMAN);
    const answer = async () => {
      const res = await getTodoAnswer(new Request(`http://x/api/todos/${t.id}`), { params: Promise.resolve({ id: t.id }) });
      return ((await res.json()) as { todo: Record<string, unknown> }).todo;
    };
    expect(await answer()).toMatchObject({ milestoneAt: null });
    await mark(t.id, true);
    const marked = await answer();
    expect(marked.milestoneAt).toEqual(expect.any(String));
    expect(marked).not.toHaveProperty("milestonePosition");
    await mark(t.id, false);
    expect(await answer()).toMatchObject({ milestoneAt: null });
    expect((await mark(t.id, "yes")).status).toBe(400);
    // The strip's move went with the strip: a milestone body names no row, so it is refused.
    await mark(t.id, true);
    expect((await post(p.id, { milestone: t.ref })).status).toBe(400);
  });

  it("counts the stored questions of the todos under a milestone, and no other todo's (AFK-2752)", async () => {
    const p = await product("Questions");
    const milestone = await createTodo(p.id, "The shop opens", BY_HUMAN);
    const under = await createTodo(p.id, "The till", BY_HUMAN);
    const beside = await createTodo(p.id, "The sign", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, milestone.id, under.id);
    await mark(milestone.id, true);
    const ask = async (todoId: string, question: string) => {
      const session = await createSession("todo", todoId, "Do", "do");
      await deferQuestion({ productId: p.id, todoId, sessionId: session.id, question, options: [{ label: "Yes" }, { label: "No" }] });
    };
    await ask(under.id, "Which till?");
    await ask(under.id, "Which drawer?");
    await ask(beside.id, "Which sign?");
    // The milestone's own question is not one of the todos under it.
    await ask(milestone.id, "Open on Monday?");
    expect((await strip(p.id)).milestones[0]).toMatchObject({ ref: milestone.ref, left: 1, questions: 2 });
  });

  it("names what starts next only to a reader who sees its product, and never sends its product's id (AFK-2752)", async () => {
    const p = await product("Seen");
    const other = await product("Unseen");
    const milestone = await createTodo(p.id, "The launch", BY_HUMAN);
    const { t: theirs } = await inLine(other.id, "The relay");
    await addTodoNeed(BY_PLATFORM, milestone.id, theirs.id);
    await mark(milestone.id, true);
    const named = { ref: theirs.ref, title: theirs.title, product: other.name };
    expect((await strip(p.id)).milestones[0].next).toEqual(named);
    const sees = (products: Record<string, string>) => ({ [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products }), [PERSON_HEADER]: "person:tom" });
    // Read again with the answer remembered: each reader is cut from it.
    expect((await strip(p.id, sees({ [p.id]: "viewer" }))).milestones[0].next).toEqual({ ref: null, title: null, product: null });
    expect((await strip(p.id, sees({ [p.id]: "viewer", [other.id]: "viewer" }))).milestones[0].next).toEqual(named);
  });

  it("counts a need on a product the reader can't see, but names neither it nor a session there that added one (AFK-2905)", async () => {
    const p = await product("Standing");
    const other = await product("Out of sight");
    const milestone = await createTodo(p.id, "The launch", BY_HUMAN);
    const ours = await createTodo(p.id, "The landing page", BY_HUMAN);
    const theirs = await createTodo(other.id, "The relay", BY_HUMAN);
    const theirDo = await createSession("todo", theirs.id, "Do", "do");
    // It became a milestone once its first need was in; the two after it joined since then.
    await addTodoNeed(BY_PLATFORM, milestone.id, (await createTodo(p.id, "The brief", BY_HUMAN)).id);
    await mark(milestone.id, true);
    await new Promise((r) => setTimeout(r, 5));
    await addTodoNeed(byPerson({ id: "person:ada", name: "Ada" }), milestone.id, ours.id, undefined);
    await addTodoNeed(bySession(theirDo.id), milestone.id, theirs.id, undefined);

    const whole = (await strip(p.id, undefined, milestone.ref)).standing!;
    expect(whole.left).toBe(3);
    expect(whole.joined.map((r) => r.ref).sort()).toEqual([ours.ref, theirs.ref].sort());

    const sees = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [p.id]: "viewer" } }), [PERSON_HEADER]: "person:tom" };
    const cut = await strip(p.id, sees, milestone.ref);
    // Counted all the same: the milestone can't arrive without it.
    expect(cut.milestones[0].left).toBe(3);
    expect(cut.standing!.left).toBe(3);
    const row = (title: string | null) => cut.standing!.joined.find((r) => r.title === title)!;
    expect(row(ours.title)).toMatchObject({ ref: ours.ref, adder: { person: { id: "person:ada", name: "Ada" } } });
    expect(row(null)).toMatchObject({ ref: null, title: null, state: "open", adder: { session: { hidden: true, ref: null, title: "" } } });
    expect(JSON.stringify(cut)).not.toContain(theirs.ref);
    expect(JSON.stringify(cut)).not.toContain(other.id);
    // Nothing for a ref that is no milestone here.
    expect((await strip(p.id, undefined, ours.ref)).standing).toBeNull();
  });

  it("answers a placing with the row placed, after a read the memo keeps (AFK-2752)", async () => {
    const p = await product("Placing");
    const t = await createTodo(p.id, "Placed after a read", BY_HUMAN);
    const e = await createEpic({ productId: p.id, title: "Placed after a read" });
    await setTodoEpic(BY_PLATFORM, t.id, e.id);
    const roadmap = async () =>
      (await (await GET(new Request(`http://x/api/products/${p.id}/plan`), { params: Promise.resolve({ id: p.id }) })).json()) as { rows: { key: string; state: string }[] };
    expect((await roadmap()).rows.find((r) => r.key === epicKey(e.id))?.state).not.toBe("placed");
    const placed = await POST(new Request(`http://x/api/products/${p.id}/plan`, { method: "POST", body: JSON.stringify({ place: epicKey(e.id) }) }), {
      params: Promise.resolve({ id: p.id }),
    });
    const rows = ((await placed.json()) as { rows: { key: string; state: string }[] }).rows;
    expect(rows.find((r) => r.key === epicKey(e.id))?.state).toBe("placed");
    expect((await roadmap()).rows.find((r) => r.key === epicKey(e.id))?.state).toBe("placed");
  });

  /* AFK-13313: the line under a milestone's title says where its row stands, waiting for work as Plan's page decides it. */
  it("says where each milestone's row stands: placed, not placed, iced, or waiting for work only where the product manager is on", async () => {
    const on = await product("Rows");
    await setProductRole(on.id, "product_manager", true);
    const off = await product("Rows");
    const milestoneOn = async (productId: string, title: string) => {
      const m = await createTodo(productId, title, BY_HUMAN);
      await setMilestone(BY_PLATFORM, m.id, true);
      return m;
    };
    const waiting = await milestoneOn(on.id, "Takes orders");
    const met = await milestoneOn(on.id, "Ships");
    const label = await createTodo(on.id, "Shipping labels", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, met.id, label.id);
    await setTodoState(BY_PLATFORM, label.id, "closed", "done");
    const placed = await milestoneOn(on.id, "Opens");
    const iced = await milestoneOn(on.id, "Closes");
    expect((await post(on.id, { place: [`milestone:${placed.id}`] })).status).toBe(200);
    expect((await post(on.id, { ice: [`milestone:${iced.id}`], on: true })).status).toBe(200);
    const elsewhere = await milestoneOn(off.id, "Boots");

    const rows = async (productId: string) => Object.fromEntries((await strip(productId)).milestones.map((m) => [m.ref, m.row]));
    expect(await rows(on.id)).toEqual({ [waiting.ref]: "waiting", [met.ref]: "not_placed", [placed.ref]: "placed", [iced.ref]: "iced" });
    // Where the product manager is off, Plan's page lists it under Not placed yet.
    expect(await rows(off.id)).toEqual({ [elsewhere.ref]: "not_placed" });
  });

  it("dates each milestone from the schedule, at the product's own pace (AFK-3146)", async () => {
    const p = await product("Dated");
    const milestone = await createTodo(p.id, "The launch", BY_HUMAN);
    const first = await createTodo(p.id, "The landing page", BY_HUMAN);
    const second = await createTodo(p.id, "The sign-up form", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, milestone.id, first.id);
    await addTodoNeed(BY_PLATFORM, first.id, second.id);
    await mark(milestone.id, true);
    await post(p.id, { place: `milestone:${milestone.id}` });
    // A product with no pace yet has no schedule to give it a date.
    expect((await strip(p.id)).milestones[0].date).toEqual({ kind: "none", why: null });
    await setPace(p.id, 500);
    const was = await localCeiling();
    await setLocalCeiling(4);
    const fast = (await strip(p.id).finally(() => setLocalCeiling(was))).milestones[0];
    if (fast.date.kind !== "at") throw new Error(`no date: ${JSON.stringify(fast.date)}`);
    // When the schedule finishes the milestone todo itself, after the needs it waits on.
    expect(Date.parse(fast.date.at)).toBeGreaterThan(Date.now());
    expect(fast.date.yours).toBeNull();
  });

  it("says a date counts on you for an ask under it, and No date yet naming an iced need (AFK-3146)", async () => {
    const p = await product("Counts on you");
    const milestone = await createTodo(p.id, "The launch", BY_HUMAN);
    const page = await createTodo(p.id, "The landing page", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, milestone.id, page.id);
    await mark(milestone.id, true);
    await post(p.id, { place: `milestone:${milestone.id}` });
    const opsManager = await createSession("product", p.id, "Ops manager", "ops_manager");
    const ask = await fileHold({
      productId: p.id,
      hold: "ask",
      title: "Tap the card",
      body: "A real tap.",
      action: null,
      steps: [{ text: "Tap the test card" }],
      check: null,
      working: { wall: "physical", platform: "The till", why: "a hand", tried: "nothing reaches a hand" },
      filedBy: { creator: "agent", sessionId: opsManager.id },
      forTodos: [page.ref],
    });
    const dated = async () => (await strip(p.id)).milestones[0].date;
    // Its page says so at the product's own pace, which a fresh product hasn't got.
    expect((await strip(p.id, undefined, milestone.ref)).standing).toMatchObject({ date: { kind: "none", why: null }, pace: { perDay: 0, chosen: false } });
    await setPace(p.id, 500);
    const was = await localCeiling();
    await setLocalCeiling(4);
    try {
      expect(await dated()).toMatchObject({ kind: "at", yours: { ref: ask.hold.ref, more: 0 } });
      await setTodoIced(BY_PLATFORM, page.id, true);
      expect(await dated()).toEqual({ kind: "none", why: { ref: page.ref, more: 0, itself: false, words: "is iced" } });
    } finally {
      await setLocalCeiling(was);
    }
  });
});
