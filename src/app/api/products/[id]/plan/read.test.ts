import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterKept, echoesHeard, forProduct, holdClock, settled, until, watched, type HeldClock } from "@/lib/kept-testing";
import { clearCredentialUnreadable, clearProviderStop, clearTokenRefused, clearUsageLimit, listAccounts } from "@/lib/store/bound/accounts";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addJourney } from "@/lib/store/bound/journeys";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getProduct, markReadinessChecked, setTodoReading, setTodoIced, setProductRole, setTodoOnActivity, setTodoRest, setTodoWait, markWaitMet, setTodoSurfacesOn, getTodo, setTodoAcceptance, setTodoIncident, stampIncidentWait } from "@/lib/store/bound/products";
import { listPlacements, setPace, placeRow, setMilestone } from "@/lib/store/bound/roadmap";
import { createSession } from "@/lib/store/bound/sessions";
import { changePersonState, createTeam } from "@/lib/store/bound/teams";
import { createTodo, fileHold, setTodoState, updateTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { epicKey } from "@/lib/order";
import { stoppedRefs, todoStateWords, todosEnd, type FoldedPlanPayload, type WholePlanPayload } from "@/lib/plan-rows";
import { placeEpic } from "@/lib/place";
import { localCeiling, setLocalCeiling } from "@/lib/capacity";
import { liveSessions } from "@/lib/live-sessions";
import { liveStatus } from "@/lib/live-status";
import { readPlan } from "@/lib/plan-read";
import { readOrders } from "@/lib/order-read";
import { PLAN_KEEP_MS, freshenPlan } from "@/lib/plan-kept";
import { freshenSchedule } from "@/lib/schedule-kept";
import { readJourney, roadmapStart } from "@/lib/todo-journey";
import { changeCount } from "@/lib/live";
import { PUT as putPace } from "../pace/route";
import type { Sight } from "@/lib/sight";
import { needsLine } from "@/lib/incident-wait";
import { HIDDEN_TODO } from "@/lib/wait-loops";
import { GET, POST } from "./route";
import { POST as placePost } from "../place/route";

/**
 * The sweep a move ticks, which the route starts and doesn't wait for
 * (AFK-1597): while `held` stands every tick hangs on it, and the route
 * must answer all the same.
 */
const sweep = vi.hoisted(() => ({ held: null as Promise<void> | null, ticks: 0 }));
vi.mock("@/lib/ready-sweep", async (actual) => {
  const real = await actual<typeof import("@/lib/ready-sweep")>();
  const tick = async () => {
    sweep.ticks++;
    if (sweep.held) await sweep.held;
    return real.tick();
  };
  return { ...real, tick, nudgeTick: () => void tick() };
});

/**
 * Every Roadmap worked out (AFK-1832), through the harness's seam
 * (AFK-9705): counted and held by the case's own product, so a case can see
 * that a look answered without one.
 */
const plans = await vi.hoisted(async () => (await import("@/lib/kept-testing")).seam<Parameters<typeof import("@/lib/plan-read").readPlan>>("readPlan"));
vi.mock("@/lib/plan-read", async (actual) => {
  const real = await actual<typeof import("@/lib/plan-read")>();
  return { ...real, readPlan: (...args: Parameters<typeof real.readPlan>) => plans.wrap(real.readPlan)(...args) };
});

/** Run `body` with every tick held until it is done. */
async function withSweepHeld(body: () => Promise<void>) {
  let release = () => {};
  sweep.held = new Promise<void>((r) => (release = r));
  try {
    await body();
  } finally {
    sweep.held = null;
    release();
  }
}

/**
 * Plan's read and moves (AFK-3592; the Roadmap's, AFK-1185): place, reorder, send back,
 * ice and thaw rows, and set upkeep's share, over AFK-1184's store.
 */
async function move(productId: string, body: object) {
  const res = await POST(
    new Request(`http://x/api/products/${productId}/plan`, { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: productId }) },
  );
  return { status: res.status, data: (await res.json()) as WholePlanPayload & { error?: string } };
}

/** The page once its kept reading has caught up with the writes before it (AFK-1832), as the look after their nudge reads it. */
async function read(productId: string): Promise<WholePlanPayload> {
  await freshenPlan(productId);
  const res = await GET(new Request(`http://x/api/products/${productId}/plan`), { params: Promise.resolve({ id: productId }) });
  return (await res.json()) as WholePlanPayload;
}

const placedKeys = async (productId: string) =>
  (await listPlacements([productId])).filter((p) => p.position !== null).map((p) => p.key);

/**
 * Each row a todo of its own, as these tests had a person's hand-filed todos
 * before AFK-3591: a person's lone todo is upkeep now, so each is the one
 * member of an epic of its own, and `keyOf` names its row.
 */
const rowKeys = new Map<string, string>();
async function alone(productId: string, title: string) {
  const t = await createTodo(productId, title, BY_HUMAN);
  const e = await createEpic({ productId, title });
  await setTodoEpic(BY_PLATFORM, t.id, e.id);
  rowKeys.set(t.id, epicKey(e.id));
  return t;
}
const keyOf = (t: { id: string }) => rowKeys.get(t.id)!;

async function board() {
  const p = await createProduct(`Roadmap ${Math.random().toString(36).slice(2)}`);
  const a = await alone(p.id, "a by hand");
  const b = await alone(p.id, "b by hand");
  const epic = await createEpic({ productId: p.id, title: "An epic" });
  const c = await createTodo(p.id, "c in the epic", BY_HUMAN);
  await setTodoEpic(BY_PLATFORM, c.id, epic.id);
  return { p, a, b, c, epic };
}

describe("/api/products/[id]/plan: its rows and moves", () => {
  /*
   * AFK-1832: an unstarted todo's journey and the page take its start from
   * one reading of the Roadmap, kept off the request path, and a look after
   * a write answers with it as it stands while its refresh is on its way.
   * First in the file (AFK-9705), so no session a case below leaves can
   * list as stuck in the Inbox when a case here moves the clock.
   */
  describe("the kept reading", () => {
    /** The clock, held for each case 1 ms into a 10 s bucket of the orders, and moved only where a case says (AFK-9705). */
    let clock: HeldClock;
    beforeEach(() => {
      clock = holdClock();
    });
    afterEach(async () => {
      await afterKept({ seams: [plans] });
    });

    /** A product with one placed todo the schedule queues, its sweep held so nothing starts it. */
    async function queuedTodo(body: (p: { id: string }, t: { id: string; ref: string }) => Promise<void>) {
      const p = await createProduct(`Kept ${Math.random().toString(36).slice(2)}`);
      const t = await alone(p.id, "queued, never started");
      await setPace(p.id, 500);
      const was = await localCeiling();
      let release = () => {};
      sweep.held = new Promise<void>((r) => (release = r));
      try {
        // As the readiness test below: no earlier tick's stop on the default account holds its start.
        const latch = (globalThis as { __afkReadyTicking?: { ticking: boolean } }).__afkReadyTicking;
        await until(() => expect(latch?.ticking ?? false, "a tick still running").toBe(false), 10_000, 20);
        await clearCredentialUnreadable("default");
        await clearTokenRefused("default");
        await clearProviderStop("default");
        await clearUsageLimit("default");
        await setLocalCeiling(4);
        await move(p.id, { place: keyOf(t) });
        // What moves beside the reading brought to rest before the case's first read of it: the Plan stands on the
        // Inbox's summary, through the cells' schedule (AFK-9680).
        await settled(() => freshenPlan(p.id), freshenSchedule);
        await body(p, t);
      } finally {
        await setLocalCeiling(was);
        sweep.held = null;
        release();
      }
    }

    const look = async (productId: string) =>
      (await (await GET(new Request(`http://x/api/products/${productId}/plan`), { params: Promise.resolve({ id: productId }) })).json()) as WholePlanPayload;

    it("gives a queued todo's journey and the page one start, worked out once, and answers a look after a write as it stands", async () => {
      await queuedTodo(async (p, t) => {
        const page = await read(p.id);
        const start = roadmapStart(page, t.ref);
        expect(start, "the schedule queues it").not.toBeNull();
        const worked = plans.calls(forProduct(p.id));
        expect((await readJourney((await getTodo(t.id))!))!.projectedStart).toBe(start);
        expect(plans.calls(forProduct(p.id)), "the journey works none of its own out").toBe(worked);

        // A write the Roadmap reads, then looks while the refresh they start is held.
        const held = plans.hold(forProduct(p.id));
        await setTodoIced(BY_PLATFORM, t.id, true);
        await echoesHeard();
        const moved = await watched();
        const nudges = changeCount();
        const stateOn = (r: WholePlanPayload) => r.rows.find((row) => row.key === keyOf(t))!.todos[0].state.kind;
        expect(stateOn(await look(p.id)), "the page as it stood").toBe("queued");
        expect((await readJourney((await getTodo(t.id))!))!.projectedStart).toBe(start);
        await held.entered;
        expect(plans.calls(forProduct(p.id)), "one refresh, which both looks share").toBe(worked + 1);

        held.release();
        await freshenPlan(p.id);
        expect(changeCount(), "the refresh a write began nudged").toBeGreaterThan(nudges);
        const after = await look(p.id);
        expect(stateOn(after)).toBe("iced");
        expect((await readJourney((await getTodo(t.id))!))!.projectedStart).toBeNull();
        // Everything since the write only read, so a look after it shares its refresh or reads what that kept.
        expect(plans.calls(forProduct(p.id)), `no refresh but the one the write began (${await moved.said()})`).toBe(worked + 1);
        await moved.stop();
      });
    });

    it("nudges for a refresh only the clock began only where its rows or their todos' states moved", async () => {
      await queuedTodo(async (p, t) => {
        const page = await read(p.id);
        // Between the read and the count goes only the echoes' marker, which moves nothing (AFK-9714).
        await echoesHeard();
        const moved = await watched();
        const nudges = changeCount();
        // On to the next minute, so the start the schedule gives it, a minute's, moves: 10 to 60 s, past the 10 s buckets
        // of the orders and the Inbox and the summary's 10 s age, short of KEPT_MAX_MS and INBOX_STUCK_COOL_MS. No case
        // before this block leaves a session that could list as stuck in the Inbox past that cool.
        clock.set(Math.ceil(clock.now() / 60_000) * 60_000 + 1);
        try {
          const worked = plans.calls(forProduct(p.id));
          await freshenPlan(p.id);
          expect(plans.calls(forProduct(p.id)), "worked out again").toBe(worked + 1);
          const after = await look(p.id);
          expect(after.rows.map((r) => r.key)).toEqual(page.rows.map((r) => r.key));
          expect(roadmapStart(after, t.ref), "kept as worked out again").not.toBe(roadmapStart(page, t.ref));
          const count = changeCount();
          expect(count, `its dates moved with the clock, and nothing else (${await moved.said()})`).toBe(nudges);
        } finally {
          await moved.stop();
        }
      });
    });

    it("answers a chosen pace's page at once, from a reading begun after it", async () => {
      await queuedTodo(async (p) => {
        expect((await read(p.id)).perDay).toBe(500);
        const res = await putPace(
          new Request(`http://x/api/products/${p.id}/pace`, { method: "PUT", body: JSON.stringify({ usdPerDay: 250 }) }),
          { params: Promise.resolve({ id: p.id }) },
        );
        expect(res.status).toBe(200);
        expect((await look(p.id)).perDay).toBe(250);
      });
    });
  });

  /* AFK-1375: a held row dragged into the order brings its todos' outside needs just ahead of it. */
  it("places a held row's outside needs just ahead of it, and a need that takes a decision refuses nothing", async () => {
    const { p, a, b, c, epic } = await board();
    await move(p.id, { place: keyOf(a) });
    await addTodoNeed(BY_PLATFORM, c.id, b.id);
    const iced = await createTodo(p.id, "iced need", BY_HUMAN);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await addTodoNeed(BY_PLATFORM, c.id, iced.id);
    const { status } = await move(p.id, { place: epicKey(epic.id), before: keyOf(a) });
    expect(status).toBe(200);
    expect(await placedKeys(p.id)).toEqual([keyOf(b), epicKey(epic.id), keyOf(a)]);
    // A move of a row already placed brings nothing: the need's row a person unplaced stays out.
    await move(p.id, { unplace: keyOf(b) });
    await move(p.id, { place: epicKey(epic.id) });
    expect(await placedKeys(p.id)).toEqual([keyOf(a), epicKey(epic.id)]);
  });

  /* AFK-1190: the product manager's move back reads on its row until anyone moves it again. */
  it("shows the product manager's why on a row it moved back, until a person moves it", async () => {
    const { p, a, epic } = await board();
    await move(p.id, { place: epicKey(epic.id) });
    await move(p.id, { place: keyOf(a) });
    await placeEpic(BY_PLATFORM, p.id, epic.id, "end", "The other work demos first");
    const row = (await read(p.id)).rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row).toMatchObject({ state: "placed", movedBack: { why: "The other work demos first" } });
    expect(await placedKeys(p.id)).toEqual([keyOf(a), epicKey(epic.id)]);
    expect((await read(p.id)).rows.find((r) => r.key === keyOf(a))!.movedBack).toBeNull();

    const { data } = await move(p.id, { place: epicKey(epic.id), before: keyOf(a) });
    expect(data.rows.find((r) => r.key === epicKey(epic.id))).toMatchObject({ state: "placed", movedBack: null });
  });

  it("reads every row held until placed, with upkeep at its default share", async () => {
    const { p, epic } = await board();
    const page = await read(p.id);
    expect(page.rows.map((r) => r.state)).toEqual(["held", "held", "held"]);
    expect(page.upkeep.share).toBe(25);
    const row = page.rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row.epic).toMatchObject({ ref: epic.ref, title: "An epic", homeName: null });
    expect(row.todos.map((t) => t.title)).toEqual(["c in the epic"]);
  });

  it("places rows at the end or ahead of another, and reorders them", async () => {
    const { p, a, b, epic } = await board();
    expect((await move(p.id, { place: keyOf(a) })).status).toBe(200);
    await move(p.id, { place: keyOf(b) });
    expect(await placedKeys(p.id)).toEqual([keyOf(a), keyOf(b)]);
    const { data } = await move(p.id, { place: epicKey(epic.id), before: keyOf(a) });
    expect(data.rows.filter((r) => r.state === "placed").map((r) => r.key)).toEqual([epicKey(epic.id), keyOf(a), keyOf(b)]);
    // A placed row moves the same way.
    await move(p.id, { place: keyOf(b), before: epicKey(epic.id) });
    expect(await placedKeys(p.id)).toEqual([keyOf(b), epicKey(epic.id), keyOf(a)]);
  });

  /* AFK-1510: a selection moves as a block, in its order, and a list is checked whole before anything is written. */
  it("places a list of held rows at once, in the list's order, at the end, ahead of a row or at the top", async () => {
    const { p, a, b, epic } = await board();
    const d = await alone(p.id, "d by hand");
    await move(p.id, { place: keyOf(d) });
    const { status } = await move(p.id, { place: [keyOf(b), epicKey(epic.id), keyOf(a)] });
    expect(status).toBe(200);
    expect(await placedKeys(p.id)).toEqual([keyOf(d), keyOf(b), epicKey(epic.id), keyOf(a)]);

    // Ahead of one row: the block lands just there, keeping its order.
    await move(p.id, { place: [keyOf(a), keyOf(b)], before: keyOf(d) });
    expect(await placedKeys(p.id)).toEqual([keyOf(a), keyOf(b), keyOf(d), epicKey(epic.id)]);

    // To the top: ahead of the first row the list doesn't carry.
    await move(p.id, { place: [epicKey(epic.id), keyOf(a)], before: "top" });
    expect(await placedKeys(p.id)).toEqual([epicKey(epic.id), keyOf(a), keyOf(b), keyOf(d)]);

    // Move down one is a place ahead of the row after next.
    await move(p.id, { place: [keyOf(a)], before: keyOf(d) });
    expect(await placedKeys(p.id)).toEqual([epicKey(epic.id), keyOf(b), keyOf(a), keyOf(d)]);

    // Back to Not placed yet, and Ice, take lists too.
    await move(p.id, { unplace: [keyOf(b), keyOf(d)] });
    expect(await placedKeys(p.id)).toEqual([epicKey(epic.id), keyOf(a)]);
    const { data } = await move(p.id, { ice: [keyOf(b), keyOf(d)], on: true });
    expect(data.rows.filter((r) => r.state === "iced").map((r) => r.key).sort()).toEqual([keyOf(b), keyOf(d)].sort());
  });

  it("checks every key in a list before writing any, and refuses another product's row", async () => {
    const { p, a, b } = await board();
    const other = await board();
    await move(p.id, { place: keyOf(a) });

    // One key from another product: nothing moves.
    const foreign = await move(p.id, { place: [keyOf(b), keyOf(other.a)] });
    expect(foreign.status).toBe(409);
    expect(await placedKeys(p.id)).toEqual([keyOf(a)]);
    expect(await placedKeys(other.p.id)).toEqual([]);
    expect((await move(p.id, { unplace: [keyOf(a), keyOf(other.a)] })).status).toBe(409);
    expect(await placedKeys(p.id)).toEqual([keyOf(a)]);

    // One iced row in a place: nothing moves.
    await move(p.id, { ice: keyOf(b), on: true });
    const c = await alone(p.id, "c held");
    expect((await move(p.id, { place: [keyOf(c), keyOf(b)] })).status).toBe(409);
    expect(await placedKeys(p.id)).toEqual([keyOf(a)]);

    // A row named twice, an empty list, and a before inside the block are refused.
    expect((await move(p.id, { place: [keyOf(c), keyOf(c)] })).status).toBe(400);
    expect((await move(p.id, { place: [] })).status).toBe(400);
    expect((await move(p.id, { place: [keyOf(c), keyOf(a)], before: keyOf(a) })).status).toBe(409);
    expect(await placedKeys(p.id)).toEqual([keyOf(a)]);
  });

  it("sends a row back to Not placed yet, ices it and thaws it back where it was", async () => {
    const { p, a, b } = await board();
    await move(p.id, { place: keyOf(a) });
    await move(p.id, { place: keyOf(b) });
    expect((await move(p.id, { unplace: keyOf(a) })).data.rows.find((r) => r.key === keyOf(a))!.state).toBe("held");
    expect((await move(p.id, { ice: keyOf(b), on: true })).data.rows.find((r) => r.key === keyOf(b))!.state).toBe("iced");
    // An iced row is thawed before it is placed.
    expect((await move(p.id, { place: keyOf(b) })).status).toBe(409);
    const thawed = (await move(p.id, { ice: keyOf(b), on: false })).data.rows.find((r) => r.key === keyOf(b))!;
    expect(thawed).toMatchObject({ state: "placed" });
    expect((await placedKeys(p.id))[0]).toBe(keyOf(b));
  });

  /* AFK-1597: the answer is the write and one read; the sweep runs after it. */
  it("answers a move and a share without waiting for the sweep it starts", async () => {
    const { p, a, b } = await board();
    await withSweepHeld(async () => {
      const before = sweep.ticks;
      const placed = await move(p.id, { place: [keyOf(a), keyOf(b)] });
      expect(placed.status).toBe(200);
      expect(placed.data.rows.filter((r) => r.state === "placed").map((r) => r.key)).toEqual([keyOf(a), keyOf(b)]);
      const shared = await move(p.id, { share: 30 });
      expect(shared.data.upkeep.share).toBe(30);
      expect(sweep.ticks).toBe(before + 2);
    });
  });

  it("sets upkeep's share, and refuses one that isn't a whole percent", async () => {
    const { p } = await board();
    expect((await move(p.id, { share: 40 })).data.upkeep.share).toBe(40);
    expect((await getProduct(p.id))!.upkeepShare).toBe(40);
    expect((await move(p.id, { share: 101 })).status).toBe(400);
    expect((await move(p.id, { share: 12.5 })).status).toBe(400);
  });

  it("refuses a row the order doesn't hold now, or a before outside the order", async () => {
    const { p, a, b } = await board();
    expect((await move(p.id, { place: "todo:nothing" })).status).toBe(409);
    expect((await move(p.id, { place: keyOf(a), before: keyOf(b) })).status).toBe(409);
    expect((await move(p.id, { ice: keyOf(a), on: "yes" })).status).toBe(400);
    expect((await move(p.id, {})).status).toBe(400);
  });

  /* AFK-1446: a row's asks and its done fold, from every todo of the row on this product. */
  it("lists an epic's asks as yours and folds its done todos, never a won't-do", async () => {
    const p = await createProduct(`Spent ${Math.random().toString(36).slice(2)}`);
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const explore = await createSession("product", p.id, "Explore");
    const byExplore = { creator: "agent" as const, sessionId: explore.id };
    const epic = await createEpic({ productId: p.id, title: "Spent epic" });
    const done = await createTodo(p.id, "done", byExplore);
    const open = await createTodo(p.id, "open", byExplore);
    const dropped = await createTodo(p.id, "won't do", BY_HUMAN);
    const theirs = await createTodo(elsewhere.id, "on another product", BY_HUMAN);
    const outside = await createTodo(p.id, "the exploration's, outside the epic", byExplore);
    for (const t of [done, open, dropped, theirs]) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    const opsManager = await createSession("product", p.id, "Ops manager", "ops_manager");
    const ask = (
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
      })
    ).hold;
    await setTodoEpic(BY_PLATFORM, ask.id, epic.id);

    const doSession = await createSession("todo", done.id, "Do", "do");
    await setTodoState(BY_PLATFORM, done.id, "closed", "done");
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");

    // An upkeep todo, filed by a Do, closed this week.
    const loose = await createTodo(p.id, "a loose end", { creator: "agent", sessionId: doSession.id });
    await setTodoState(BY_PLATFORM, loose.id, "closed", "done");

    const page = await read(p.id);
    const row = page.rows.find((r) => r.key === epicKey(epic.id))!;
    // The ask shows in its epic's row as yours, and never joins the order.
    // Yours comes ahead of work that waits its turn (AFK-1509).
    expect(row.todos.map((t) => [t.ref, t.state.kind])).toEqual([
      [ask.ref, "you"],
      [open.ref, "needs"],
    ]);
    const yours = row.todos.find((t) => t.state.kind === "you")!;
    expect(todoStateWords(yours.state, page.now)).toBe("Yours, in your Inbox since today");
    // The fold at the foot: the done todo, and never the won't-do.
    expect(row.done.map((d) => d.ref)).toEqual([done.ref]);

    // The exploration's todo outside the epic is upkeep since AFK-3591.
    expect(page.rows.map((r) => r.kind)).toEqual(["epic"]);
    expect(page.upkeep.todos.map((t) => t.ref)).toEqual([outside.ref]);

    // Upkeep's fold is the last 7 days'.
    expect(page.upkeep.done.map((d) => d.ref)).toEqual([loose.ref]);
  });

  /* AFK-10219: a click op in an epic's row wears its own mark, as an ask does. */
  it("marks an epic's click op as one, and its plain ask as an ask", async () => {
    const p = await createProduct(`Clicked ${Math.random().toString(36).slice(2)}`);
    const explore = await createSession("product", p.id, "Explore");
    const epic = await createEpic({ productId: p.id, title: "Clicked epic" });
    const work = await createTodo(p.id, "open", { creator: "agent", sessionId: explore.id });
    await setTodoEpic(BY_PLATFORM, work.id, epic.id);
    const opsManager = await createSession("product", p.id, "Ops manager", "ops_manager");
    const file = async (title: string, clickOp: boolean) => {
      const { hold } = await fileHold({
        productId: p.id,
        hold: "ask",
        title,
        body: "",
        action: null,
        steps: [{ text: "Make the App" }],
        check: null,
        working: { wall: "not_invited", platform: "GitHub", why: "a dashboard alone", tried: "https://docs.github.com/en/rest/apps" },
        ...(clickOp
          ? { clickOp: { effect: "The App exists.", reach: "the fixture org", undo: "Delete it", platform: "GitHub", account: "fixture-bot", hosts: ["github.com"], signIn: { kind: "screen" as const }, keeps: [], uses: [], approvers: "production" as const, approved: null } }
          : {}),
        filedBy: { creator: "agent", sessionId: opsManager.id },
        forTodos: [work.ref],
      });
      await setTodoEpic(BY_PLATFORM, hold.id, epic.id);
      return hold;
    };
    const clicked = await file("Make the App", true);
    const asked = await file("Tap the card", false);
    const row = (await read(p.id)).rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row.todos.find((t) => t.ref === clicked.ref)).toMatchObject({ hold: "ask", clickOp: true });
    expect(row.todos.find((t) => t.ref === asked.ref)).not.toHaveProperty("clickOp");
  });

  /* AFK-3213: a todo a part of afk filed is upkeep's on Plan too, its done included. */
  it("counts a todo the lander filed in upkeep, and a sessionless agent todo from before there too (AFK-3591)", async () => {
    const p = await createProduct(`Part ${Math.random().toString(36).slice(2)}`);
    const fix = await createTodo(p.id, "x passes only on a retry", { creator: "agent", part: "lander" });
    const legacy = await createTodo(p.id, "an agent's todo from before", { creator: "agent" });
    await setTodoState(BY_PLATFORM, fix.id, "closed", "done");

    const page = await read(p.id);
    expect(page.upkeep.done.map((d) => d.ref)).toEqual([fix.ref]);
    expect(page.rows).toEqual([]);
    expect(page.upkeep.todos.map((t) => t.ref)).toEqual([legacy.ref]);
  });

  /* AFK-1446: a waiting row's sub-line says the day in words. */
  it("says a placed epic that waits on a day waits until that day", async () => {
    const { p, c, epic } = await board();
    await setTodoSurfacesOn(BY_PLATFORM, c.id, "2099-11-08");
    await move(p.id, { place: epicKey(epic.id) });
    const row = (await read(p.id)).rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row.waitingOn).toEqual(["waits until 8 Nov"]);
    expect(todoStateWords(row.todos[0].state, (await read(p.id)).now)).toBe("Waits until 8 Nov");
    expect(row.todos[0].bar!.wait).toEqual({ until: "2099-11-08" });
  });

  /* AFK-4029: a Waiting row leads with what it waits on: the outside todos its own need, soonest first, else its first todo's state. */
  it("leads a Waiting row with the outside todos it needs, soonest first, or else with its first todo's state", async () => {
    const { p, c, epic } = await board();
    await setTodoSurfacesOn(BY_PLATFORM, c.id, "2099-11-08");
    await move(p.id, { place: epicKey(epic.id) });
    const rowOf = async (sight?: Sight) => (await readPlan(p.id, Date.now(), undefined, sight))!.rows.find((r) => r.key === epicKey(epic.id))!;
    const dated = await rowOf();
    expect(dated.band).toBe("waiting");
    expect(dated.lead).toMatchObject({ kind: "state", todo: { ref: c.ref, state: { kind: "until", words: "until 8 Nov" } } });

    // Its todos need work in another placed item, and on a product the reader can't see.
    await setTodoSurfacesOn(BY_PLATFORM, c.id, null);
    const other = await createEpic({ productId: p.id, title: "Other work" });
    const first = await createTodo(p.id, "first outside", BY_HUMAN);
    const second = await createTodo(p.id, "second outside", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, first.id, other.id);
    await setTodoEpic(BY_PLATFORM, second.id, other.id);
    await addTodoNeed(BY_PLATFORM, c.id, second.id);
    await addTodoNeed(BY_PLATFORM, c.id, first.id);
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createTodo(elsewhere.id, "their work", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, c.id, theirs.id);
    await move(p.id, { place: epicKey(other.id), before: epicKey(epic.id) });
    await freshenPlan(p.id);
    expect((await rowOf()).lead).toEqual({ kind: "needs", ref: first.ref, more: 2 });
    // What the reader can't see counts in the rest, and is never named.
    const viewer: Sight = { all: null, clients: {}, products: { [p.id]: "viewer" } };
    const cut = (await rowOf(viewer)).lead;
    expect(cut).toEqual({ kind: "needs", ref: first.ref, more: 2 });
    expect(JSON.stringify(cut)).not.toContain(theirs.ref);

    // A row that can start leads with nothing.
    expect((await read(p.id)).rows.find((r) => r.key === epicKey(other.id))!.lead).toBeNull();
  });

  /* AFK-14299: work waiting on a request to another team says where it stands with the team, folded and unfolded, and a Do parked on it too. */
  it("says where a request its work waits on stands with the team, on the row's lead and its todo, and on a Do parked on it", async () => {
    const { p, c, epic } = await board();
    const team = await createTeam({ clientId: (await getProduct(p.id))!.clientId, name: "Payments platform", people: [], holderPersonId: null, productIds: [], by: null });
    const request = { teamId: team.id, kind: "know" as const, need: "Which version stays?", why: "The work needs it.", known: [], neededBy: null, about: null, linkedTodoId: null, closed: null };
    const filed = (await fileHold({ productId: p.id, hold: "request", title: "Which version stays?", body: "", action: null, check: null, request, filedBy: { creator: "agent", sessionId: null }, forTodos: [c.ref] })).hold;
    await move(p.id, { place: epicKey(epic.id) });
    await freshenPlan(p.id);
    const rowOf = async (sight?: Sight) => (await readPlan(p.id, Date.now(), undefined, sight))!.rows.find((r) => r.key === epicKey(epic.id))!;
    const row = await rowOf();
    const words = "waits on an Admin to raise it · today";
    expect(row.lead).toEqual({ kind: "needs", ref: filed.ref, more: 0, team: { words, stalled: false } });
    expect(row.todos.find((t) => t.ref === c.ref)!.state).toEqual({ kind: "team", words, stalled: false, more: 0 });
    expect(todoStateWords(row.todos.find((t) => t.ref === c.ref)!.state, (await read(p.id)).now)).toBe("Waits on an Admin to raise it · today");
    // A Do parked on the request says the same, from its chain.
    await setTodoOnActivity(BY_PLATFORM, c.id, true);
    await setTodoWait(BY_PLATFORM, c.id, { on: { kind: "todo", todoId: filed.id, ref: filed.ref }, why: "parked on the request" });
    await freshenPlan(p.id);
    expect((await rowOf()).todos.find((t) => t.ref === c.ref)!.state).toEqual({ kind: "team", words, stalled: false, more: 0 });
    // A reader who can't see the product sees no plan of it at all; one who can reads the team's words.
    const member: Sight = { all: null, clients: {}, products: { [p.id]: "member" } };
    expect((await rowOf(member)).todos.find((t) => t.ref === c.ref)!.state).toMatchObject({ kind: "team" });
    // An upkeep todo that needs it says the same, and its bar keeps the wait mark a need draws.
    const loose = await createTodo(p.id, "upkeep work", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, loose.id, filed.id);
    await freshenPlan(p.id);
    const inUpkeep = (await readPlan(p.id, Date.now()))!.upkeep.todos.find((t) => t.ref === loose.ref)!;
    expect([inUpkeep.state, inUpkeep.bar?.wait]).toEqual([{ kind: "team", words, stalled: false, more: 0 }, { until: null }]);
    // A Do parked on work of another product that needs the request: its chain ends there, though nothing of this product needs it on the way.
    const sibling = await createProduct(`Sibling ${Math.random().toString(36).slice(2)}`, { clientId: (await getProduct(p.id))!.clientId });
    const between = await createTodo(sibling.id, "between on a sibling", BY_HUMAN);
    await fileHold({ productId: sibling.id, hold: "request", title: "Which region?", body: "", action: null, check: null, request: { ...request, need: "Which region" }, filedBy: { creator: "agent", sessionId: null }, forTodos: [between.ref] });
    const far = await createTodo(p.id, "far in the epic", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, far.id, epic.id);
    await setTodoOnActivity(BY_PLATFORM, far.id, true);
    await setTodoWait(BY_PLATFORM, far.id, { on: { kind: "todo", todoId: between.id, ref: between.ref }, why: "parked on other work" });
    await freshenPlan(p.id);
    expect((await rowOf()).todos.find((t) => t.ref === far.ref)!.state).toEqual({ kind: "team", words: "waits on an Admin to raise it · today", stalled: false, more: 0 });
    // A todo iced while it needs the request reads Iced, a person's "not now" first.
    const iced = await createTodo(p.id, "iced in the epic", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, iced.id, epic.id);
    await addTodoNeed(BY_PLATFORM, iced.id, filed.id);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await freshenPlan(p.id);
    expect((await rowOf()).todos.find((t) => t.ref === iced.ref)!.state).toEqual({ kind: "iced" });
    // A Do with a session live on it reads as that session does, whatever its chain.
    const live = await createSession("todo", c.id, "Do", "do");
    const listLive = vi.spyOn(liveSessions, "listLive").mockReturnValue([{ id: live.id }] as never);
    const withLive = vi.spyOn(liveStatus, "withLiveStatus").mockImplementation(async (sessions) => sessions.map((x) => ({ ...x, status: "running", rest: null, asks: 0 })) as never);
    try {
      expect((await rowOf()).todos.find((t) => t.ref === c.ref)!.state).toEqual({ kind: "working" });
    } finally {
      listLive.mockRestore();
      withLive.mockRestore();
    }
  });

  /* AFK-14300: work waiting on an Ask says where its person stands on it, once one is set, and nothing for Not started. */
  it("says where the person on an Ask its work waits on stands, on the row's lead and its todo", async () => {
    const { p, c, epic } = await board();
    const working = { wall: "not_invited" as const, platform: "the portal", why: "no API", tried: "https://example.com/api" };
    const ask = (await fileHold({ productId: p.id, hold: "ask", title: "Submit the form", body: "", action: null, steps: [{ text: "Submit it" }], check: null, working, filedBy: { creator: "agent", sessionId: null }, forTodos: [c.ref] })).hold;
    await move(p.id, { place: epicKey(epic.id) });
    await freshenPlan(p.id);
    const rowOf = async () => (await readPlan(p.id, Date.now()))!.rows.find((r) => r.key === epicKey(epic.id))!;
    expect((await rowOf()).todos.find((t) => t.ref === c.ref)!.state.kind).not.toBe("team");
    await changePersonState(ask.id, () => ({ state: "on_it", at: new Date().toISOString(), by: { id: "jo", name: "Jo Bell" }, block: null, told: null, writing: null }));
    await freshenPlan(p.id);
    const row = await rowOf();
    const words = "waits on Jo Bell · on it since today";
    expect(row.lead).toEqual({ kind: "needs", ref: ask.ref, more: 0, team: { words, stalled: false } });
    expect(row.todos.find((t) => t.ref === c.ref)!.state).toEqual({ kind: "team", words, stalled: false, more: 0 });
  });

  /* AFK-8579: a milestone placed below the epic holding its needs waits on them, its own todo a proof. */
  it("puts a proof row whose needs show under a row above it in Waiting, leading with the need the schedule starts soonest", async () => {
    const { p, c, epic } = await board();
    const later = await createTodo(p.id, "later in the epic", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, later.id, epic.id);
    const milestone = await createTodo(p.id, "Milestone: it ships", BY_HUMAN);
    await setTodoReading(milestone.id, { kind: "proof", size: "S", landsCode: false, reason: null, model: "Sonnet" });
    await addTodoNeed(BY_PLATFORM, milestone.id, later.id);
    await addTodoNeed(BY_PLATFORM, milestone.id, c.id);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    await placeRow(BY_PLATFORM, p.id, epicKey(epic.id), "front");
    await placeRow(BY_PLATFORM, p.id, `milestone:${milestone.id}`, "end");
    await freshenPlan(p.id);
    const row = (await readPlan(p.id, Date.now()))!.rows.find((r) => r.key === `milestone:${milestone.id}`)!;
    expect(row.todos.map((t) => t.ref)).toEqual([milestone.ref]);
    expect(row.band).toBe("waiting");
    expect(row.lead).toEqual({ kind: "needs", ref: c.ref, more: 1 });
  });

  /* AFK-3147: Waiting follows one rule on every kind of row, a proof's clock among the waits. */
  it("says Waiting on a hand-filed row and an epic whose work all waits outside it, a proving Do among it", async () => {
    const { p, a, c, epic } = await board();
    await setTodoSurfacesOn(BY_PLATFORM, a.id, "2099-11-08");
    await setTodoOnActivity(BY_PLATFORM, c.id, true);
    const until = new Date(Date.now() + 20 * 3_600_000).toISOString();
    await setTodoRest(BY_PLATFORM, c.id, { at: until, why: "a half-day soak", for: "proving" });
    const d = await createTodo(p.id, "d in the epic", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, d.id, epic.id);
    await setTodoSurfacesOn(BY_PLATFORM, d.id, "2099-11-09");
    await move(p.id, { place: keyOf(a) });
    await move(p.id, { place: epicKey(epic.id) });
    const page = await read(p.id);
    const hand = page.rows.find((r) => r.key === keyOf(a))!;
    expect(hand).toMatchObject({ waitingOn: ["waits until 8 Nov"], needsYou: [] });
    const row = page.rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row.waitingOn!.sort()).toEqual([expect.stringMatching(new RegExp(`^${c.ref} proving until `)), "waits until 9 Nov"].sort());

    // A todo that can start takes the row out of Waiting.
    await setTodoSurfacesOn(BY_PLATFORM, d.id, null);
    expect((await read(p.id)).rows.find((r) => r.key === epicKey(epic.id))!.waitingOn).toBeNull();
  });

  /* AFK-1509: an unfolded row lists its open todos with a state and a bar each, in order, and folds what is done. */
  it("unfolds a row into its todos, each with its state and its own bar from the schedule, done folded at the foot", async () => {
    const p = await createProduct(`Unfold ${Math.random().toString(36).slice(2)}`);
    const epic = await createEpic({ productId: p.id, title: "Unfolded" });
    const make = async (title: string) => {
      const t = await createTodo(p.id, title, BY_HUMAN);
      await setTodoEpic(BY_PLATFORM, t.id, epic.id);
      return t;
    };
    const needed = await make("needed first");
    const needing = await make("needs another");
    const dated = await make("waits on a day");
    const resting = await make("rests on the clock");
    const waiting = await make("waits on another todo");
    const stopped = await make("stopped by a person");
    const done = await make("done already");
    await addTodoNeed(BY_PLATFORM, needing.id, needed.id);
    await setTodoSurfacesOn(BY_PLATFORM, dated.id, "2099-11-08");
    await setTodoOnActivity(BY_PLATFORM, resting.id, true);
    const until = new Date(Date.now() + 20 * 3_600_000).toISOString();
    await setTodoRest(BY_PLATFORM, resting.id, { at: until, why: "a half-day soak", for: "proving" });
    await setTodoOnActivity(BY_PLATFORM, waiting.id, true);
    await setTodoWait(BY_PLATFORM, waiting.id, { on: { kind: "todo", todoId: needed.id, ref: needed.ref }, why: "its need lands" });
    await setTodoState(BY_PLATFORM, stopped.id, "closed", "done");
    await setTodoState(BY_PLATFORM, stopped.id, "open");
    await setTodoState(BY_PLATFORM, done.id, "closed", "done");
    await setPace(p.id, 500);
    await move(p.id, { place: epicKey(epic.id) });

    // The suite's local cell runs nothing at once, which schedules nothing.
    const was = await localCeiling();
    await setLocalCeiling(4);
    const page = await read(p.id).finally(() => setLocalCeiling(was));
    const row = page.rows.find((r) => r.key === epicKey(epic.id))!;
    const words = (ref: string) => todoStateWords(row.todos.find((t) => t.ref === ref)!.state, page.now);
    // Dos under way, then queued, then waits: dated first, then needs; stopped last, beside iced (AFK-5674).
    expect(row.todos.slice(0, 2).map((t) => t.ref).sort()).toEqual([resting.ref, waiting.ref].sort());
    expect(row.todos.slice(2).map((t) => [t.ref, t.state.kind])).toEqual([
      [needed.ref, "queued"],
      [dated.ref, "until"],
      [needing.ref, "needs"],
      [stopped.ref, "stopped"],
    ]);
    // A rest for proving rests in Proving, as its card does (AFK-2292).
    expect(words(resting.ref)).toMatch(/^Proving until /);
    expect(row.todos.find((t) => t.ref === resting.ref)!.state).toMatchObject({ until, line: "a half-day soak" });
    expect(row.todos.find((t) => t.ref === waiting.ref)!.state).toMatchObject({ ref: needed.ref, line: "its need lands" });
    expect(words(stopped.ref)).toBe("Stopped");
    expect(words(needed.ref)).toMatch(/^Queued, starts /);
    expect(words(dated.ref)).toBe("Waits until 8 Nov");
    expect(row.todos.find((t) => t.ref === needing.ref)!.state).toEqual({ kind: "needs", refs: [needed.ref], more: 0 });

    // Each bar is the schedule's own, and a todo under way carries its stub.
    const queued = row.todos.find((t) => t.ref === needed.ref)!;
    expect(queued.bar).toMatchObject({ underWay: false, running: false });
    expect(queued.bar!.spans.length).toBeGreaterThan(0);
    expect(queued.bar!.startH).toBeGreaterThanOrEqual(0);
    expect(queued.bar!.endH).toBe(queued.bar!.spans.at(-1)!.toH);
    expect(row.todos.find((t) => t.ref === resting.ref)!.bar).toMatchObject({ underWay: true, running: false });
    expect(row.todos.find((t) => t.ref === dated.ref)!.bar!.wait).toEqual({ until: "2099-11-08" });
    // A need the order meets is scheduled after it, so it draws a bar rather than a mark under Later.
    const after = row.todos.find((t) => t.ref === needing.ref)!.bar!;
    expect(after.wait).toBeUndefined();
    expect(after.startH!).toBeGreaterThanOrEqual(queued.bar!.endH!);

    expect(row.done).toEqual([{ ref: done.ref, title: "done already", closedAt: expect.any(String) }]);

    // A held row's todos draw no bar.
    await move(p.id, { unplace: epicKey(epic.id) });
    const held = (await read(p.id)).rows.find((r) => r.key === epicKey(epic.id))!;
    expect(held.todos.every((t) => t.bar === null)).toBe(true);
  });

  /* AFK-1563: on a product that checks readiness, placed work the ops manager hasn't checked gets no start. */
  it("says Being checked for a placed todo awaiting its readiness check, and schedules it once checked", async () => {
    const p = await createProduct(`Checked ${Math.random().toString(36).slice(2)}`);
    for (const role of ["product_manager", "ops_manager"] as const) await setProductRole(p.id, role, true);
    const epic = await createEpic({ productId: p.id, title: "Unchecked" });
    const t = await createTodo(p.id, "awaits its check", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    const heldTodo = await alone(p.id, "held, so not checked yet");
    await setPace(p.id, 500);
    // A tick, this move's or an earlier test's, may stop the default account where
    // this machine has no credential for it: stamped unreadable, refused, or stopped
    // by its provider. Its pool then holds every start in the schedule too
    // (AFK-3144). This test is about the check, so the sweep is held and the
    // account cleared. A tick an earlier test started may have passed the hold
    // before it stood and, under the lander's load, still be sweeping: it would
    // stamp the account after the clear (AFK-3265), so it is waited out first.
    const was = await localCeiling();
    let release = () => {};
    sweep.held = new Promise<void>((r) => (release = r));
    try {
      const latch = (globalThis as { __afkReadyTicking?: { ticking: boolean } }).__afkReadyTicking;
      await vi.waitFor(() => expect(latch?.ticking ?? false, "a tick still running").toBe(false), { timeout: 10_000, interval: 20 });
      await clearCredentialUnreadable("default");
      await clearTokenRefused("default");
      await clearProviderStop("default");
      await clearUsageLimit("default");
      await move(p.id, { place: epicKey(epic.id) });
      await setLocalCeiling(4);
      const unfolded = async () => {
        const page = await read(p.id);
        const row = page.rows.find((r) => r.key === epicKey(epic.id))!;
        return { page, row, todo: row.todos.find((x) => x.ref === t.ref)! };
      };
      const before = await unfolded();
      expect(before.todo.state).toEqual({ kind: "checking" });
      expect(todoStateWords(before.todo.state, before.page.now)).toBe("Being checked for readiness");
      // No start, no stretch on the bar: its mark sits under Later.
      expect(before.todo.bar).toMatchObject({ spans: [], startH: null, wait: { until: null } });
      expect(before.row.bar.waits).toEqual([{ ref: t.ref, until: null, checking: true }]);
      // Held work is checked only once placed, so says nothing.
      const heldRow = before.page.rows.find((r) => r.key === keyOf(heldTodo))!;
      expect(heldRow.todos[0].state).toEqual({ kind: "none" });

      await markReadinessChecked([t.id]);
      const after = await unfolded();
      const account = (await listAccounts()).find((x) => x.id === "default");
      expect(after.todo.state.kind, `the default account: ${JSON.stringify(account)}`).toBe("queued");
      expect(after.row.bar.waits).toEqual([]);
    } finally {
      await setLocalCeiling(was);
      sweep.held = null;
      release();
    }
  });

  /* AFK-3591: a milestone and a journey are rows of their own, named by them, the milestone holding its needs. */
  it("draws a milestone's row and a journey's, each named by its ref and title, in the order the sweep starts them", async () => {
    const p = await createProduct(`Items ${Math.random().toString(36).slice(2)}`);
    const need = await createTodo(p.id, "the need", BY_HUMAN);
    const milestone = await createTodo(p.id, "Milestone: it works", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, milestone.id, need.id);
    const closed = await createTodo(p.id, "a need done already", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, milestone.id, closed.id);
    await setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    await setMilestone(BY_PLATFORM, milestone.id, true);
    const journey = await addJourney({ productId: p.id, title: "A person files a todo", roles: ["person"], why: "it is the line" });
    const named = await createTodo(p.id, "named by the journey", BY_HUMAN);
    await setTodoAcceptance(BY_PLATFORM, named.id, `1. It files.\nJourney: ${journey.ref}`);
    // Marked, the milestone waits in Not placed yet until someone places it.
    expect((await read(p.id)).rows.map((r) => [r.kind, r.state])).toEqual(
      expect.arrayContaining([["milestone", "held"], ["journey", "held"]]),
    );
    await placeRow(BY_PLATFORM, p.id, `journey:${journey.id}`, "end");
    await placeRow(BY_PLATFORM, p.id, `milestone:${milestone.id}`, "front");
    const page = await read(p.id);
    expect(page.rows.map((r) => [r.kind, r.ref, r.title, r.state, r.todos.map((t) => t.ref).sort()])).toEqual([
      ["milestone", milestone.ref, "Milestone: it works", "placed", [need.ref, milestone.ref].sort()],
      ["journey", journey.ref, "A person files a todo", "placed", [named.ref]],
    ]);
    // Its done is what closed in its needs closure, which no row of its own holds.
    expect(page.rows[0].status.done).toBe(1);
    // The sweep starts the milestone's need, then the journey's todo; the milestone waits on its need, in its place.
    expect((await readOrders()).byProduct.get(p.id)!.sequence.map((t) => t.ref)).toEqual([need.ref, milestone.ref, named.ref]);
    // Unmarked, the milestone's row goes, and its need is upkeep.
    await setMilestone(BY_PLATFORM, milestone.id, false);
    expect((await listPlacements([p.id])).some((r) => r.key === `milestone:${milestone.id}`)).toBe(false);
    expect((await read(p.id)).rows.map((r) => r.kind)).toEqual(["journey"]);
  });

  /* AFK-12521: where the product manager is on, a milestone waiting for work stays off the page, never off the order. */
  it("leaves a milestone that never held work off the page where the product manager is on, until an epic goes into it", async () => {
    const on = await createProduct(`Waiting ${Math.random().toString(36).slice(2)}`);
    await setProductRole(on.id, "product_manager", true);
    const off = await createProduct(`Waiting ${Math.random().toString(36).slice(2)}`);
    const milestoneOn = async (productId: string, title: string) => {
      const m = await createTodo(productId, title, BY_HUMAN);
      await setMilestone(BY_PLATFORM, m.id, true);
      return m;
    };
    const waiting = await milestoneOn(on.id, "The shop takes orders");
    const held = await milestoneOn(on.id, "The shop ships");
    const done = await createTodo(on.id, "Shipping labels", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, held.id, done.id);
    await setTodoState(BY_PLATFORM, done.id, "closed", "done");
    const elsewhere = await milestoneOn(off.id, "The kiosk boots");
    const epic = await createEpic({ productId: on.id, title: "Orders" });
    const member = await createTodo(on.id, "Take an order", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    const milestones = async (productId: string) => (await read(productId)).rows.filter((r) => r.kind === "milestone").map((r) => r.ref);

    // Never held work: off the page. Held work that has all closed done: on it, as is every milestone where the product manager is off.
    expect(await milestones(on.id)).toEqual([held.ref]);
    expect(await milestones(off.id)).toEqual([elsewhere.ref]);
    // The order still holds it, for Place and its own page.
    expect((await readOrders()).byProduct.get(on.id)!.rows.map((r) => r.key)).toContain(`milestone:${waiting.id}`);
    // Into a milestone, as a person presses it on Plan: the milestone joins the page holding the epic.
    const into = await placePost(
      new Request(`http://x/api/products/${on.id}/place`, { method: "POST", body: JSON.stringify({ item: epicKey(epic.id), at: { milestone: waiting.id } }) }),
      { params: Promise.resolve({ id: on.id }) },
    );
    expect(into.status).toBe(200);
    const page = await read(on.id);
    expect(page.rows.filter((r) => r.kind === "milestone").map((r) => [r.ref, r.todos.map((t) => t.ref).sort()])).toEqual(
      expect.arrayContaining([[waiting.ref, [member.ref, waiting.ref].sort()]]),
    );
  });

  /* AFK-1455: a wait on another product's work, and the why naming it, reach only someone who sees that product. */
  it("says a wait on work the reader can't see without naming it, or the why that does", async () => {
    const { p, c, epic } = await board();
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createTodo(elsewhere.id, "their work", BY_HUMAN);
    await move(p.id, { place: epicKey(epic.id) });
    await setTodoOnActivity(BY_PLATFORM, c.id, true);
    await setTodoWait(BY_PLATFORM, c.id, { on: { kind: "todo", todoId: theirs.id, ref: theirs.ref }, why: `waiting for ${theirs.ref} to land` });
    const viewer: Sight = { all: null, clients: {}, products: { [p.id]: "viewer" } };
    const stateOf = async (sight?: Sight) =>
      (await readPlan(p.id, Date.now(), undefined, sight))!.rows.find((r) => r.key === epicKey(epic.id))!.todos.find((t) => t.ref === c.ref)!.state;
    const cut = await stateOf(viewer);
    expect(cut).toEqual({ kind: "waits_on", ref: "work on a product you can't see", line: null, hidden: true });
    expect(JSON.stringify(cut)).not.toContain(theirs.ref);
    expect(await stateOf()).toEqual({ kind: "waits_on", ref: theirs.ref, line: `waiting for ${theirs.ref} to land` });
  });

  /* AFK-1509: a Do at work reads Working, ahead of everything; one whose rest needs you reads Needs you, with its line. */
  it("names the flow column a sleeping Do's card rests in: its Verify, and its landing queued or running (AFK-2292)", async () => {
    const { p, epic } = await board();
    const make = async (title: string) => {
      const t = await createTodo(p.id, title, BY_HUMAN);
      await setTodoEpic(BY_PLATFORM, t.id, epic.id);
      return t;
    };
    const [verifying, queued, running, landed, failed, health] = await Promise.all(
      ["verifying", "queued", "running", "landed", "failed", "health"].map((n) => make(`its landing ${n}`)),
    );
    await move(p.id, { place: epicKey(epic.id) });
    const landing = { kind: "landing" as const, landingId: "l1", repo: "afk", branch: "b" };
    const waits = [
      [verifying, { kind: "verify" as const, verificationId: "v1", repo: "afk", branch: "b", round: 1 }],
      [queued, landing],
      [running, { ...landing, landingId: "l2" }],
      [landed, { ...landing, landingId: "l3", landed: "9d41c7b0000" }],
      [failed, { ...landing, landingId: "l4", outcome: "failed" as const }],
      [health, { kind: "health" as const, url: "http://127.0.0.1:2351/health", commit: "9d41c7b0000" }],
    ] as const;
    for (const [t, on] of waits) {
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
      await setTodoWait(BY_PLATFORM, t.id, { on, why: "asleep" });
    }
    await markWaitMet(failed.id);
    const row = (await read(p.id)).rows.find((r) => r.key === epicKey(epic.id))!;
    const now = new Date().toISOString();
    const words = (ref: string) => todoStateWords(row.todos.find((t) => t.ref === ref)!.state, now);
    expect(words(verifying.ref)).toBe("Waiting for the Verify · round 1");
    expect(words(queued.ref)).toBe("Landing on afk");
    expect(words(running.ref)).toBe("Landing on afk");
    // A wait stamped with its push and not yet met, as integration's restart left one until AFK-10549, reads as its landing.
    expect(words(landed.ref)).toBe("Landing on afk");
    expect(words(health.ref)).toBe("Proving");
    // Its landing ended: its Do's wait is met, and it rests in Blocked until a slot frees.
    expect(row.todos.find((t) => t.ref === failed.ref)!.state.kind).toBe("activity");
  });

  it("says Working for a todo a Do works on, and Needs you for one whose Do's rest needs you", async () => {
    const { p, c, epic } = await board();
    const d = await createTodo(p.id, "d in the epic", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, d.id, epic.id);
    await move(p.id, { place: epicKey(epic.id) });
    for (const t of [c, d]) await setTodoOnActivity(BY_PLATFORM, t.id, true);
    const working = await createSession("todo", d.id, "Do", "do");
    const asking = await createSession("todo", c.id, "Do", "do");
    const rest = { state: "needs_you" as const, line: "asks which plan to buy", read: false };
    const listLive = vi.spyOn(liveSessions, "listLive").mockReturnValue([{ id: working.id }, { id: asking.id }] as never);
    const withLive = vi.spyOn(liveStatus, "withLiveStatus").mockImplementation(async (sessions) =>
      sessions.map((s) => ({ ...s, status: s.id === working.id ? "running" : "idle", rest: s.id === working.id ? null : rest, asks: 0 })) as never,
    );
    try {
      const row = (await read(p.id)).rows.find((r) => r.key === epicKey(epic.id))!;
      expect(row.todos.map((t) => [t.ref, t.state])).toEqual([
        [d.ref, { kind: "working" }],
        [c.ref, { kind: "you", line: "asks which plan to buy" }],
      ]);
      expect(row.todos[0].bar).toMatchObject({ underWay: true, running: true });
      expect(todoStateWords(row.todos[1].state, new Date().toISOString())).toBe("Needs you");
      // Needs you wins over Waiting, and the row names what needs you (AFK-3147).
      expect(row.needsYou).toEqual([c.ref]);
      expect(row.waitingOn).toBeNull();
    } finally {
      listLive.mockRestore();
      withLive.mockRestore();
    }
  });

});

/* AFK-4027: Plan's Incidents band, and an incident in no item while it is marked. */
describe("/api/products/[id]/plan: the Incidents band", () => {
  it("lists open incidents oldest mark first, each in no item's todos or counts, and puts one back once unmarked", async () => {
    const { p, a, c, epic } = await board();
    const d = await createTodo(p.id, "d in the epic", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, d.id, epic.id);
    await move(p.id, { place: epicKey(epic.id) });
    const loose = await createTodo(p.id, "an upkeep incident", BY_HUMAN);
    const before = await read(p.id);
    expect(before.incidents).toEqual([]);
    const epicReady = before.rows.find((r) => r.key === epicKey(epic.id))!.status;
    const upkeepWaiting = before.upkeep.status;

    await setTodoIncident(BY_PLATFORM, loose.id, "The board is down");
    await setTodoIncident(BY_PLATFORM, c.id, "Every landing fails");
    const page = await read(p.id);
    expect(page.incidents.map((i) => i.ref)).toEqual([loose.ref, c.ref]);
    expect(page.incidents[1]).toMatchObject({ title: "c in the epic", line: "Every landing fails", epic: { ref: epic.ref, title: "An epic" } });
    expect(page.incidents[0].epic).toBeNull();
    expect(page.incidents.every((i) => i.stands.kind === "waiting" && i.stands.words.length > 0)).toBe(true);
    // Gone from its item's unfolded rows and counts, and from upkeep's.
    const row = page.rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row.todos.map((t) => t.ref)).toEqual([d.ref]);
    expect(row.status.ready + row.status.waiting + row.status.running).toBe(epicReady.ready + epicReady.waiting + epicReady.running - 1);
    expect(page.upkeep.todos.map((t) => t.ref)).not.toContain(loose.ref);
    expect(page.upkeep.status.ready + page.upkeep.status.waiting).toBe(upkeepWaiting.ready + upkeepWaiting.waiting - 1);

    // Unmarked, it is back in its item, and the band holds only what is still marked.
    await setTodoIncident(BY_PLATFORM, c.id, null);
    const after = await read(p.id);
    expect(after.incidents.map((i) => i.ref)).toEqual([loose.ref]);
    expect(after.rows.find((r) => r.key === epicKey(epic.id))!.todos.map((t) => t.ref).sort()).toEqual([c.ref, d.ref].sort());
    // Closed, it leaves the band, and with none open there is no band.
    await setTodoState(BY_PLATFORM, loose.id, "closed", "done");
    expect((await read(p.id)).incidents).toEqual([]);
    void a;
  });

  it("says why an incident waits in the words the sweep stamped on it (AFK-3995)", async () => {
    const { p, c } = await board();
    await setTodoIncident(BY_PLATFORM, c.id, "Every landing fails");
    await stampIncidentWait(c.id, { kind: "slots", line: "all 2 of Fixture's Do slots are in use" });
    const page = await read(p.id);
    expect(page.incidents[0].stands).toEqual({ kind: "waiting", words: "All 2 of Fixture's Do slots are in use" });
  });

  it("names an incident's needs in the band only where the reader sees their product (AFK-14634)", async () => {
    const { p, a, c } = await board();
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createTodo(elsewhere.id, "their work", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, c.id, a.id);
    await addTodoNeed(BY_PLATFORM, c.id, theirs.id);
    await setTodoIncident(BY_PLATFORM, c.id, "Every landing fails");
    await stampIncidentWait(c.id, { kind: "needs", line: needsLine([a.ref, theirs.ref]) });
    const wordsFor = async (sight?: Sight) => {
      const [incident] = (await readPlan(p.id, Date.now(), undefined, sight))!.incidents;
      return incident.stands.kind === "waiting" ? incident.stands.words : null;
    };
    // A reader who sees both products reads both refs.
    const both: Sight = { all: null, clients: {}, products: { [p.id]: "viewer", [elsewhere.id]: "viewer" } };
    expect(await wordsFor(both)).toBe(`It needs ${a.ref}, ${theirs.ref} done first`);
    // One who sees only this product reads the other as read_todo's needs say it.
    const viewer: Sight = { all: null, clients: {}, products: { [p.id]: "viewer" } };
    const cut = await wordsFor(viewer);
    expect(cut).toBe(`It needs ${a.ref}, ${HIDDEN_TODO} done first`);
    expect(cut).not.toContain(theirs.ref);
  });

  it("leaves out an item whose open work is all marked, and draws it again once one is unmarked", async () => {
    const { p, a } = await board();
    await move(p.id, { place: keyOf(a) });
    await setTodoIncident(BY_PLATFORM, a.id, "The board is down");
    expect((await read(p.id)).rows.map((r) => r.key)).not.toContain(keyOf(a));
    await setTodoIncident(BY_PLATFORM, a.id, null);
    expect((await read(p.id)).rows.find((r) => r.key === keyOf(a))).toMatchObject({ state: "placed", todos: [{ ref: a.ref }] });
  });

  it("reads an incident whose Do rests on Activity as waiting, in Plan's words for its card", async () => {
    const { p, c } = await board();
    await setTodoIncident(BY_PLATFORM, c.id, "Every landing fails");
    await setTodoOnActivity(BY_PLATFORM, c.id, true);
    const [incident] = (await read(p.id)).incidents;
    expect(incident.stands.kind).toBe("waiting");
    expect(incident.stands.kind === "waiting" && incident.stands.words).toMatch(/^[A-Z]/);
  });
});

/*
 * AFK-3814: a client asking for lean rows is sent each fold's count and none
 * of its done todos, whatever their number, and the fold's own GET sends the
 * same done todos the whole answer gives a tab on the build before.
 */
describe("Plan's folds, fetched as they open (AFK-3814)", () => {
  async function folded() {
    const p = await createProduct(`Folds ${Math.random().toString(36).slice(2)}`);
    const epic = await createEpic({ productId: p.id, title: "A long-lived epic" });
    await createTodo(p.id, "open work", BY_HUMAN).then((t) => setTodoEpic(BY_PLATFORM, t.id, epic.id));
    const done: string[] = [];
    for (let i = 0; i < 12; i++) {
      const t = await createTodo(p.id, `done ${i}`, BY_HUMAN);
      await setTodoEpic(BY_PLATFORM, t.id, epic.id);
      await setTodoState(BY_PLATFORM, t.id, "closed", "done");
      done.push(t.ref);
    }
    const dropped = await createTodo(p.id, "dropped", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, dropped.id, epic.id);
    await setTodoState(BY_PLATFORM, dropped.id, "closed", "wont_do");
    const loose = await createTodo(p.id, "a loose end", BY_HUMAN);
    await setTodoState(BY_PLATFORM, loose.id, "closed", "done");
    // A closed ask with no epic is no row's.
    const ask = (
      await fileHold({
        productId: p.id,
        hold: "ask",
        title: "Tap the card",
        body: "A real tap.",
        action: null,
        steps: [{ text: "Tap the test card" }],
        check: null,
        working: { wall: "physical", platform: "The till", why: "a hand", tried: "nothing reaches a hand" },
        filedBy: BY_HUMAN,
        forTodos: [],
      })
    ).hold;
    await setTodoState(BY_PLATFORM, ask.id, "closed", "done");
    return { p, epic, done, loose };
  }
  const fold = async (productId: string, row: string) => {
    await freshenPlan(productId);
    const { GET: foldGET } = await import("./done/route");
    const res = await foldGET(new Request(`http://x/api/products/${productId}/plan/done?row=${encodeURIComponent(row)}`), { params: Promise.resolve({ id: productId }) });
    return { status: res.status, body: (await res.json()) as { done: { ref: string }[]; error?: string } };
  };

  it("sends lean rows their counts alone, and the fold's GET the done todos the whole answer gives", async () => {
    const { p, epic, done, loose } = await folded();
    const whole = await read(p.id);
    await freshenPlan(p.id);
    const lean = (await (await GET(new Request(`http://x/api/products/${p.id}/plan?rows=lean`), { params: Promise.resolve({ id: p.id }) })).json()) as WholePlanPayload;
    const key = epicKey(epic.id);
    const wholeRow = whole.rows.find((r) => r.key === key)!;
    const leanRow = lean.rows.find((r) => r.key === key)!;
    expect(wholeRow.done.map((d) => d.ref).sort()).toEqual([...done].sort());
    expect(leanRow).not.toHaveProperty("done");
    expect(leanRow.doneCount).toBe(12);
    expect(lean.upkeep).not.toHaveProperty("done");
    // AFK-4090's age of the reading survives the lean cut.
    expect(lean).toHaveProperty("readAt");
    expect(lean.upkeep.doneCount).toBe(1);
    for (const r of lean.rows) expect(r).not.toHaveProperty("done");
    expect(JSON.stringify(lean)).not.toContain("done 0");

    expect((await fold(p.id, key)).body.done).toEqual(wholeRow.done);
    expect((await fold(p.id, "upkeep")).body.done).toEqual(whole.upkeep.done);
    expect(whole.upkeep.done.map((d) => d.ref)).toEqual([loose.ref]);
  });

  it("cuts upkeep's fold to the last 7 days, never an epic's", async () => {
    const { p, epic } = await folded();
    const week = await readPlan(p.id, Date.now() + 8 * 86_400_000);
    expect(week!.upkeep.done).toEqual([]);
    expect(week!.rows.find((r) => r.key === epicKey(epic.id))!.done).toHaveLength(12);
  });

  it("refuses a row with no fold, and answers 404 for a product that isn't there", async () => {
    const { p } = await folded();
    for (const row of ["todo:x", "milestone:x", "journey:x", "epic:", "nope", ""]) {
      expect([row, (await fold(p.id, row)).status]).toEqual([row, 400]);
    }
    expect((await fold("no-such-product", "upkeep")).status).toBe(404);
    // An epic with no row on Plan has no fold.
    expect((await fold(p.id, "epic:00000000-0000-0000-0000-000000000000")).body.done).toEqual([]);
  });
});

/*
 * AFK-4525: a client asking for folded rows is sent no row's or upkeep's
 * open todos, whatever their number, and a row's own GET sends the todos the
 * lean answer lists for it, at the product's own pace or a tried one.
 */
describe("Plan's rows, their todos fetched as they unfold (AFK-4525)", () => {
  async function plan() {
    const p = await createProduct(`Unfolds ${Math.random().toString(36).slice(2)}`);
    const epic = await createEpic({ productId: p.id, title: "An epic with open work" });
    for (let i = 0; i < 3; i++) await createTodo(p.id, `in the epic ${i}`, BY_HUMAN).then((t) => setTodoEpic(BY_PLATFORM, t.id, epic.id));
    const stopped = await createTodo(p.id, "a stopped loose end", BY_HUMAN);
    // Reopened, so stopped until a person lifts it (AFK-1184).
    await setTodoState(BY_PLATFORM, stopped.id, "closed", "done");
    await setTodoState(BY_PLATFORM, stopped.id, "open");
    for (let i = 0; i < 4; i++) await createTodo(p.id, `a loose end ${i}`, BY_HUMAN);
    const other = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createEpic({ productId: other.id, title: "Another product's epic" });
    await createTodo(other.id, "their work", BY_HUMAN).then((t) => setTodoEpic(BY_PLATFORM, t.id, theirs.id));
    return { p, epic, other, theirs };
  }
  // The kept schedule too, which a tried pace starts from (AFK-5094).
  const get = async (productId: string, query: string) => {
    await Promise.all([freshenPlan(productId), freshenSchedule()]);
    return await (await GET(new Request(`http://x/api/products/${productId}/plan?${query}`), { params: Promise.resolve({ id: productId }) })).json();
  };
  const rowGET = async (productId: string, query: string) => {
    await Promise.all([freshenPlan(productId), freshenSchedule()]);
    const { GET: todosGET } = await import("./todos/route");
    const res = await todosGET(new Request(`http://x/api/products/${productId}/plan/todos?${query}`), { params: Promise.resolve({ id: productId }) });
    return { status: res.status, body: (await res.json()) as { todos: { ref: string }[]; error?: string } };
  };

  it("sends folded rows without their todos, and each row's GET the todos the lean answer lists", async () => {
    const { p, epic } = await plan();
    const lean = (await get(p.id, "rows=lean")) as WholePlanPayload;
    const folded = (await get(p.id, "rows=folded")) as FoldedPlanPayload;
    const key = epicKey(epic.id);
    const leanRow = lean.rows.find((r) => r.key === key)!;
    expect(leanRow.todos).toHaveLength(3);
    for (const r of folded.rows) {
      expect(r).not.toHaveProperty("todos");
      expect(r).not.toHaveProperty("done");
    }
    expect(folded.upkeep).not.toHaveProperty("todos");
    expect(folded).toHaveProperty("readAt");
    const foldedRow = folded.rows.find((r) => r.key === key)!;
    // What a folded row draws is the lean row's, but its todos.
    const { todos: _todos, ...rest } = leanRow;
    expect(foldedRow).toEqual({ ...rest, todosEndH: todosEnd(leanRow.todos, lean.now) });
    expect(folded.upkeep.stopped).toEqual(stoppedRefs(lean.upkeep.todos));
    expect(folded.upkeep.stopped).toHaveLength(1);
    expect(JSON.stringify(folded)).not.toContain("a loose end");

    expect((await rowGET(p.id, `row=${encodeURIComponent(key)}`)).body.todos).toEqual(leanRow.todos);
    expect((await rowGET(p.id, "row=upkeep")).body.todos).toEqual(lean.upkeep.todos);
    expect(lean.upkeep.todos.length).toBeGreaterThanOrEqual(4);
  });

  it("sends a row's todos at a tried pace as Plan at that pace lists them", async () => {
    const { p, epic } = await plan();
    const key = epicKey(epic.id);
    const tried = (await get(p.id, "rows=lean&pace=75")) as WholePlanPayload;
    expect((await rowGET(p.id, `row=${encodeURIComponent(key)}&pace=75`)).body.todos).toEqual(tried.rows.find((r) => r.key === key)!.todos);
  });

  it("refuses a key that names no row, lists nothing for a row on another product, and answers 404 for a product that isn't there", async () => {
    const { p, theirs } = await plan();
    for (const row of ["epic:", "nope", ""]) expect([row, (await rowGET(p.id, `row=${row}`)).status]).toEqual([row, 400]);
    // Another product's epic is no row of this Plan's: its work is never sent here.
    const elsewhere = await rowGET(p.id, `row=${encodeURIComponent(epicKey(theirs.id))}`);
    expect(elsewhere).toEqual({ status: 200, body: { todos: [] } });
    expect((await rowGET("no-such-product", "row=upkeep")).status).toBe(404);
  });
});

/* AFK-12885: Place goes ahead where a need waits on a person, and the placed row says so. */
describe("a milestone placed while a need waits on a person", () => {
  it("is placed, reads Needs you naming the parked todo, and keeps the other in line", async () => {
    const p = await createProduct(`Waits ${Math.random().toString(36).slice(2)}`);
    const epic = await createEpic({ productId: p.id, title: "Checkout" });
    const parked = await createTodo(p.id, "Take a card payment", BY_HUMAN);
    const other = await createTodo(p.id, "Send a receipt", BY_HUMAN);
    for (const t of [parked, other]) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
    const milestone = await createTodo(p.id, "Milestone: first sale", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    for (const t of [parked, other]) await addTodoNeed(BY_PLATFORM, milestone.id, t.id);
    // Its Do parked on a question stored in the person's Inbox.
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    await setTodoWait(BY_PLATFORM, parked.id, { on: { kind: "card" }, why: "asks which provider to take cards with" });

    const res = await placePost(
      new Request(`http://x/api/products/${p.id}/place`, { method: "POST", body: JSON.stringify({ item: `milestone:${milestone.id}`, at: "end" }) }),
      { params: Promise.resolve({ id: p.id }) },
    );
    expect({ status: res.status, waiting: (await res.json()).waiting, placed: await placedKeys(p.id) }).toEqual({
      status: 200,
      waiting: [{ ref: parked.ref, productId: p.id, why: "parked" }],
      placed: [`milestone:${milestone.id}`],
    });

    const row = (await read(p.id)).rows.find((r) => r.key === `milestone:${milestone.id}`)!;
    expect({ state: row.state, needsYou: row.needsYou, todos: row.todos.map((t) => [t.ref, t.state.kind]) }).toMatchObject({
      state: "placed",
      needsYou: [parked.ref],
      todos: expect.arrayContaining([[parked.ref, "you"], [other.ref, expect.any(String)]]),
    });
    // The parked need is left as it was: still on Activity, still waiting on the person.
    expect(await getTodo(parked.id)).toMatchObject({ onActivityAt: expect.any(String), waitOn: { kind: "card" } });
  });
});
