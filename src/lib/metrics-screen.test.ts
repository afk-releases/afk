import { describe, expect, it } from "vitest";
import { openStore, PERSONAL_CLIENT_ID } from "./store";
import type { DoEnd, DoEvent, DoEventType, DoneTodo } from "./store/measures";
import { BY_HUMAN, type AskWorking, type Todo, BY_PLATFORM } from "./domain/todos";
import type { StoredClickOp } from "./domain/click-ops";
import { buildMetricsScreen } from "./metrics-screen";
import type { MetricsScreenDeps } from "./metrics-screen-types";
import { TEST_DB } from "./store/test-store";

/**
 * The Metrics screen's read (AFK-500), over a board of its own: real products
 * and todos, and the event log handed over as rows, so each test says exactly
 * which events happened when.
 *
 * Every moment is noon UTC or near it, so it falls on the same local day in
 * every timezone the suite runs in. "Now" is Thursday 1 Oct 2026, so the week
 * running is the one of Monday 28 Sep.
 */
const NOW = "2026-10-01T12:00:00.000Z";
const H = 60 * 60 * 1000;
const CLICK_OP: Omit<StoredClickOp, "approved"> = {
  effect: "The App exists.",
  reach: "the fixture org",
  undo: "Delete it",
  platform: "GitHub",
  account: "fixture-bot",
  hosts: ["github.com"],
  signIn: { kind: "screen" },
  keeps: [],
  uses: [],
  approvers: "production",
};
const at = (day: string, hour = 12) => new Date(Date.parse(`${day}T12:00:00.000Z`) + (hour - 12) * H).toISOString();

async function board() {
  const store = openStore(TEST_DB);
  const widget = await store.createProduct("Widget");
  const gadget = await store.createProduct("Gadget");
  const ends: DoEnd[] = [];
  const events: DoEvent[] = [];
  const done: DoneTodo[] = [];
  const filed: { productId: string; createdAt: string }[] = [];
  const wontDo: { productId: string; closedAt: string }[] = [];
  const firstDo = new Map<string, string>();
  let n = 0;
  const deps: MetricsScreenDeps = {
    ...store,
    firstDoAt: async () => "2026-08-25T09:00:00.000Z",
    doEndsSince: async (from) => {
      const last = new Map<string, DoEnd>();
      for (const e of ends) if (e.endedAt >= from && (last.get(e.sessionId)?.endedAt ?? "") <= e.endedAt) last.set(e.sessionId, e);
      return [...last.values()];
    },
    doEventsBetween: async (types, from, to) =>
      events.filter((e) => types.includes(e.type) && e.at >= from && e.at < to).sort((a, b) => (a.at < b.at ? -1 : 1)),
    doneTodosBetween: async (from, to) => done.filter((t) => t.closedAt >= from && t.closedAt < to),
    filedTodosBetween: async (from, to) => filed.filter((t) => t.createdAt >= from && t.createdAt < to),
    wontDoTodosBetween: async (from, to) => wontDo.filter((t) => t.closedAt >= from && t.closedAt < to),
    firstDoAtFor: async (ids) => new Map(ids.filter((id) => firstDo.has(id)).map((id) => [id, firstDo.get(id)!])),
    hrefs: { todo: (productId, ref) => `/p/${productId}/t/${ref}` },
  };

  /** A Do on a fresh todo of `product`, started at `start`. */
  const doOn = async (product = widget, start = at("2026-09-29", 9), title = `Todo ${++n}`) => {
    const todo = await store.createTodo(product.id, title, BY_HUMAN);
    const sessionId = `s${n}-${todo.ref}`;
    const base = { sessionId, todoId: todo.id, productId: product.id };
    const event = (type: DoEventType, when: string, fields: Partial<DoEvent> = {}) => {
      events.push({ ...base, type, at: when, ...fields });
      if (type === "status" && (fields.status === "ended" || fields.status === "error")) {
        ends.push({ ...base, createdAt: start, endedAt: when, status: fields.status });
      }
    };
    event("user_input", start);
    return { todo, sessionId, event };
  };
  /** A todo of `kind` closed done at `closedAt`, with each of `costs` spent on a Do session of its own. */
  const doneTodo = async (kind: DoneTodo["kind"], closedAt: string, costs: number[], product = widget) => {
    const todo = await store.createTodo(product.id, `Done ${++n}`, BY_HUMAN);
    for (const usd of costs) {
      const s = await store.createSession("todo", todo.id, "Do", "do");
      await store.recordSpend({ source: "session", accountId: "default", sessionId: s.id, costUsd: usd, at: closedAt });
    }
    done.push({ id: todo.id, productId: product.id, kind, createdAt: closedAt, closedAt });
    return todo;
  };
  /**
   * A todo filed at `filedAt`, closed `outcome` at `closedAt` (open when
   * absent), its first Do session started at `firstDoAt` (none when absent).
   */
  const flowTodo = async (o: {
    filedAt: string;
    closedAt?: string;
    outcome?: "done" | "wont_do";
    firstDoAt?: string;
    product?: typeof widget;
  }) => {
    const product = o.product ?? widget;
    const todo = await store.createTodo(product.id, `Flow ${++n}`, BY_HUMAN);
    filed.push({ productId: product.id, createdAt: o.filedAt });
    if (o.firstDoAt) firstDo.set(todo.id, o.firstDoAt);
    if (o.closedAt) {
      await store.setTodoState(BY_PLATFORM, todo.id, "closed", o.outcome ?? "done");
      if (o.outcome === "wont_do") wontDo.push({ productId: product.id, closedAt: o.closedAt });
      else done.push({ id: todo.id, productId: product.id, kind: null, createdAt: o.filedAt, closedAt: o.closedAt });
    }
    return todo;
  };
  return { store, widget, gadget, deps, doOn, doneTodo, flowTodo };
}

/** `productId` is a product's scope, `productIds` a client's of those products (AFK-830), `clientId` that client. */
const build = async (
  deps: MetricsScreenDeps,
  {
    productId,
    productIds,
    clientId,
    ...opts
  }: { week?: string; productId?: string; productIds?: string[]; clientId?: string } = {},
) =>
  await buildMetricsScreen(deps, {
    now: NOW,
    ...opts,
    scope: productId
      ? { kind: "product", name: "Product", productIds: [productId] }
      : productIds
        ? { kind: "client", name: "Client", clientId, productIds }
        : null,
  });
const shown = (s: Awaited<ReturnType<typeof build>>) => s.withoutYou.weeks[s.withoutYou.weeks.length - 1];

describe("the week", () => {
  it("opens on the week now running, and names six Monday-to-Monday weeks ending at it", async () => {
    const { deps } = await board();
    const s = await build(deps);
    expect(s.week.monday).toBe("2026-09-28");
    expect(s.week.current).toBe(true);
    expect(s.next).toBeNull();
    expect(s.prev).toBe("2026-09-21");
    expect(s.withoutYou.weeks.map((w) => w.monday)).toEqual([
      "2026-08-24",
      "2026-08-31",
      "2026-09-07",
      "2026-09-14",
      "2026-09-21",
      "2026-09-28",
    ]);
  });

  it("takes any day of a week as that week, and keeps between the first Do and now", async () => {
    const { deps } = await board();
    expect((await build(deps, { week: "2026-09-17" })).week.monday).toBe("2026-09-14");
    expect((await build(deps, { week: "2026-09-17" })).next).toBe("2026-09-21");
    expect((await build(deps, { week: "2027-01-04" })).week.monday).toBe("2026-09-28");
    const first = await build(deps, { week: "2026-01-05" });
    expect(first.week.monday).toBe("2026-08-24");
    expect(first.prev).toBeNull();
    expect((await build(deps, { week: "not a day" })).week.monday).toBe("2026-09-28");
  });
});

describe("hands-off", () => {
  it("is a Do that ended with only its opening prompt and no card", async () => {
    const { deps, doOn } = await board();
    (await doOn()).event("status", at("2026-09-29"), { status: "ended" });
    const typed = await doOn();
    typed.event("user_input", at("2026-09-29", 10));
    typed.event("status", at("2026-09-29"), { status: "ended" });
    const carded = await doOn();
    carded.event("permission_request", at("2026-09-29", 10), { requestId: "r", toolName: "Bash" });
    carded.event("permission_resolved", at("2026-09-29", 11), { requestId: "r" });
    carded.event("status", at("2026-09-29"), { status: "ended" });
    // An error end is not hands-off, whatever came before it.
    (await doOn()).event("status", at("2026-09-29"), { status: "error" });

    const w = shown(await build(deps));
    expect([w.doEnded, w.handsOff]).toEqual([4, 1]);
  });

  it("belongs to the week of the session's last end", async () => {
    const { deps, doOn } = await board();
    const revived = await doOn(undefined, at("2026-09-22"));
    revived.event("status", at("2026-09-23"), { status: "ended" });
    revived.event("status", at("2026-09-29"), { status: "ended" });
    const s = await build(deps);
    expect(s.withoutYou.weeks.map((w) => w.doEnded)).toEqual([0, 0, 0, 0, 0, 1]);
    // Browsing back to the earlier week, the session is not counted there.
    expect(shown(await build(deps, { week: "2026-09-21" })).doEnded).toBe(0);
  });
});

describe("not recorded, never zero", () => {
  it("leaves waiting time before rest events and answers before routing as null", async () => {
    const { deps } = await board();
    const weeks = (await build(deps)).withoutYou.weeks;
    // 24 Aug, 31 Aug and 7 Sep all ended before 15 Sep.
    expect(weeks.map((w) => w.waitingMs)).toEqual([null, null, null, 0, 0, 0]);
    expect(weeks.map((w) => w.answered)).toEqual([null, null, null, 0, 0, 0]);
    expect(weeks.map((w) => w.cards)).toEqual([0, 0, 0, 0, 0, 0]);
    expect((await build(deps, { week: "2026-09-07" })).withoutYou.longestWaits).toEqual([]);
  });
});

describe("cards and answers", () => {
  it("splits cards into questions and permissions, and counts every question on a card as came to you", async () => {
    const { deps, doOn } = await board();
    const d = await doOn();
    d.event("permission_request", at("2026-09-29", 10), {
      requestId: "a",
      toolName: "mcp__harness__ask_questions",
      questions: 3,
    });
    d.event("permission_request", at("2026-09-29", 11), { requestId: "b", toolName: "AskUserQuestion", questions: 1 });
    d.event("permission_request", at("2026-09-29", 13), { requestId: "c", toolName: "Bash" });
    d.event("origin_answered", at("2026-09-29", 14));
    d.event("origin_answered", at("2026-09-29", 15));
    const w = shown(await build(deps));
    expect([w.cards, w.questionCards, w.permissionCards]).toEqual([3, 2, 1]);
    expect([w.answered, w.cameToYou]).toEqual([2, 4]);
  });

  it("counts a batch forwarded and then answered by a role once, as answered", async () => {
    const { deps, doOn } = await board();
    const d = await doOn();
    // `forwardRouted` writes the forward before a role takes the batch; the
    // role's answers are `origin_answered`, and no card ever reaches you.
    d.event("origin_forwarded" as DoEvent["type"], at("2026-09-29", 10), { questions: 2 });
    d.event("origin_answered", at("2026-09-29", 11));
    d.event("origin_answered", at("2026-09-29", 11));
    const w = shown(await build(deps));
    expect([w.answered, w.cameToYou]).toEqual([2, 0]);
  });
});

describe("waiting on you", () => {
  it("runs a card to its answer and a live rest to the session's next turn, overlap counted once", async () => {
    const { deps, doOn } = await board();
    const d = await doOn();
    // A stuck rest from 10:00. A card from 12:00 inside it, answered at 13:00,
    // which closes both: asked wins the hour they overlap.
    d.event("rest", at("2026-09-29", 10), { state: "needs_you", said: "waiting", realTasks: 0, line: "CI" });
    d.event("permission_request", at("2026-09-29", 12), { requestId: "r", toolName: "AskUserQuestion", question: "Ship?" });
    d.event("permission_resolved", at("2026-09-29", 13), { requestId: "r" });
    // A second stuck rest, woken by its own wait an hour later.
    d.event("rest", at("2026-09-29", 15), { state: "needs_you", said: "waiting", realTasks: 0, line: "CI again" });
    d.event("status", at("2026-09-29", 16), { status: "running" });
    const w = shown(await build(deps));
    expect(w.waitingMs).toBe(4 * H);
    expect(w.askedMs).toBe(1 * H);
    expect(w.stuckMs).toBe(3 * H);
  });

  // AFK-569: a `waiting` turned at its ceiling is stuck, with its task still live.
  it("counts a rest the ceiling turned as stuck, not asked", async () => {
    const { deps, doOn } = await board();
    const d = await doOn();
    d.event("rest", at("2026-09-29", 10), { state: "needs_you", said: "waiting", realTasks: 1, ceiling: true, line: "Still waiting after an hour: CI" });
    d.event("status", at("2026-09-29", 12), { status: "running" });
    const w = shown(await build(deps));
    expect(w.stuckMs).toBe(2 * H);
    expect(w.askedMs).toBe(0);
  });

  // AFK-703: afk restarted under a card, and the runner asked again.
  it("closes a card asked again at the card that replaced it, not at the session's end", async () => {
    const { deps, doOn } = await board();
    const closed = await doOn();
    closed.event("permission_request", at("2026-09-29", 10), { requestId: "r1", toolName: "Bash" });
    closed.event("permission_resolved", at("2026-09-29", 11), { requestId: "r1" });
    closed.event("permission_request", at("2026-09-29", 11), { requestId: "r2", toolName: "Bash" });
    closed.event("permission_resolved", at("2026-09-29", 12), { requestId: "r2" });
    // A log from before `adopt` closed the orphan: the next card closes it.
    const old = await doOn();
    old.event("permission_request", at("2026-09-29", 14), { requestId: "r3", toolName: "Bash" });
    old.event("permission_request", at("2026-09-29", 15), { requestId: "r4", toolName: "Bash" });
    old.event("permission_resolved", at("2026-09-29", 16), { requestId: "r4" });
    const w = shown(await build(deps));
    expect(w.askedMs).toBe(4 * H);
  });

  it("closes a live rest at your answer, and counts it as asked when it was not the guard's", async () => {
    const { deps, doOn } = await board();
    const d = await doOn();
    d.event("rest", at("2026-09-29", 10), { state: "needs_you", said: "needs_you", realTasks: 0, line: "Which?" });
    d.event("user_input", at("2026-09-29", 12));
    const w = shown(await build(deps));
    expect([w.askedMs, w.stuckMs]).toEqual([2 * H, 0]);
  });

  it("clips a wait that crosses into the week at Monday", async () => {
    const { deps, doOn } = await board();
    const d = await doOn(undefined, at("2026-09-27", 9));
    d.event("rest", at("2026-09-27", 12), { state: "needs_you", line: "Over the weekend" });
    d.event("user_input", at("2026-09-28", 12));
    const s = await build(deps);
    const crossing = s.withoutYou.weeks.slice(-2).map((w) => w.waitingMs!);
    expect(crossing[0] + crossing[1]).toBe(24 * H);
    expect(crossing[1]).toBeGreaterThan(0);
  });

  describe("a parked Do", () => {
    it("waits on you until you restart it", async () => {
      const { deps, doOn } = await board();
      const d = await doOn();
      d.event("status", at("2026-09-29", 10), { status: "ended" });
      d.event("rest", at("2026-09-29", 10), { state: "needs_you", said: "waiting", realTasks: 0, line: "Parked" });
      d.event("status", at("2026-09-29", 15), { status: "starting" });
      d.event("user_input", at("2026-09-29", 15));
      expect(shown(await build(deps)).stuckMs).toBe(5 * H);
    });

    it("waits on nobody when the platform revives it, though the live part before the end still counts", async () => {
      const { deps, doOn } = await board();
      const d = await doOn();
      d.event("rest", at("2026-09-29", 10), { state: "needs_you", line: "Need you" });
      d.event("status", at("2026-09-29", 11), { status: "ended" });
      d.event("status", at("2026-09-29", 15), { status: "starting" });
      d.event("status", at("2026-09-29", 16), { status: "idle" });
      expect(shown(await build(deps)).waitingMs).toBe(1 * H);
    });

    it("still parked, waits to now unless its todo holds a rest or wait, and stops when its todo closes", async () => {
      const { store, deps, doOn } = await board();
      const parked = async (hour: number) => {
        const d = await doOn();
        d.event("status", at("2026-09-30", hour), { status: "ended" });
        d.event("rest", at("2026-09-30", hour), { state: "needs_you", said: "waiting", realTasks: 0, line: "Parked" });
        return d;
      };
      await parked(12); // to now: 24 h
      await store.setTodoRest(BY_PLATFORM, (await parked(12)).todo.id, { at: "2026-10-02T09:00:00.000Z", why: "the deploy", for: "blocked" });
      // Closed an hour into its wait, by hand, with the Do still parked.
      const closed = (await parked(12)).todo.id;
      const todosByIds = deps.todosByIds;
      deps.todosByIds = async (ids) => {
        const todos = await todosByIds(ids);
        const todo = todos.get(closed);
        if (todo) todos.set(closed, { ...todo, state: "closed", closedAt: at("2026-09-30", 13) });
        return todos;
      };
      expect(shown(await build(deps)).stuckMs).toBe(25 * H);
    });
  });
});

describe("by product and longest waits", () => {
  it("rows each product with a Do ending in the week, most Do first, and hides when scoped", async () => {
    const { deps, doOn, widget, gadget } = await board();
    (await doOn(gadget)).event("status", at("2026-09-29"), { status: "ended" });
    for (let i = 0; i < 2; i++) (await doOn(widget)).event("status", at("2026-09-29"), { status: "ended" });
    const forwarded = await doOn(widget);
    forwarded.event("permission_request", at("2026-09-29"), { requestId: "q", toolName: "AskUserQuestion", questions: 2 });

    const s = await build(deps);
    expect(s.withoutYou.byProduct.map((p) => [p.name, p.doEnded, p.handsOff, p.cameToYou])).toEqual([
      ["Widget", 2, 2, 2],
      ["Gadget", 1, 1, 0],
    ]);
    const scoped = await build(deps, { productId: gadget.id });
    expect(scoped.scope).toEqual({ kind: "product", name: "Product" });
    expect(scoped.withoutYou.byProduct).toEqual([]);
    expect(shown(scoped).doEnded).toBe(1);
  });

  it("takes a client's products together, each still its own row (AFK-830)", async () => {
    const { store, deps, doOn, widget, gadget } = await board();
    const other = await store.createProduct("Sprocket");
    (await doOn(gadget)).event("status", at("2026-09-29"), { status: "ended" });
    (await doOn(widget)).event("status", at("2026-09-29"), { status: "ended" });
    (await doOn(other)).event("status", at("2026-09-29"), { status: "ended" });

    const s = await build(deps, { productIds: [widget.id, gadget.id] });
    expect(s.scope).toEqual({ kind: "client", name: "Client" });
    expect(shown(s).doEnded).toBe(2);
    expect(s.withoutYou.byProduct.map((p) => p.name).sort()).toEqual(["Gadget", "Widget"]);
  });

  it("lists the five todos that waited longest, each opening its todo, with its latest line", async () => {
    const { deps, doOn, widget } = await board();
    const refs: string[] = [];
    for (let hours = 1; hours <= 6; hours++) {
      const d = await doOn(widget, at("2026-09-29", 6), `Waited ${hours} h`);
      refs.push(d.todo.ref);
      d.event("rest", at("2026-09-29", 7), { state: "needs_you", line: "first" });
      d.event("status", at("2026-09-29", 7.5), { status: "running" });
      d.event("rest", at("2026-09-29", 8), { state: "needs_you", said: "waiting", realTasks: 0, line: `latest ${hours}` });
      d.event("status", at("2026-09-29", 8 + hours), { status: "running" });
    }
    const rows = (await build(deps)).withoutYou.longestWaits;
    expect(rows.map((r) => r.ref)).toEqual(refs.slice(1).reverse());
    expect(rows[0]).toMatchObject({
      title: "Waited 6 h",
      hold: null,
      product: "Widget",
      href: `/p/${widget.id}/t/${refs[5]}`,
      waitMs: 6.5 * H,
      askedMs: 0.5 * H,
      stuckMs: 6 * H,
      mostly: "stuck",
      waits: 2,
      latest: "latest 6",
    });
  });

  it("marks a click op's row clickOp beside its hold, and a plain ask's not (AFK-10492)", async () => {
    const { deps, doOn, store, widget } = await board();
    const op = await doOn(widget, at("2026-09-29", 6), "A click op");
    const ask = await doOn(widget, at("2026-09-29", 6), "A plain ask");
    for (const d of [op, ask]) {
      await store.setTodoHold(d.todo.id, "ask", "Do it", null);
      d.event("rest", at("2026-09-29", 7), { state: "needs_you", line: "waiting" });
      d.event("status", at("2026-09-29", 9), { status: "running" });
    }
    await store.setClickOp(op.todo.id, CLICK_OP);
    const rows = (await build(deps)).withoutYou.longestWaits;
    expect(rows.find((r) => r.title === "A click op")).toMatchObject({ hold: "ask", clickOp: true });
    expect(rows.find((r) => r.title === "A plain ask")).toMatchObject({ hold: "ask" });
    expect(rows.find((r) => r.title === "A plain ask")).not.toHaveProperty("clickOp");
  });
});

describe("flow", () => {
  const flowWeek = (s: Awaited<ReturnType<typeof build>>) => s.flow.weeks[s.flow.weeks.length - 1];

  it("counts what was filed and closed in each week, done and won't do apart", async () => {
    const { deps, flowTodo } = await board();
    await flowTodo({ filedAt: at("2026-09-22"), closedAt: at("2026-09-29") });
    await flowTodo({ filedAt: at("2026-09-29"), closedAt: at("2026-09-30") });
    await flowTodo({ filedAt: at("2026-09-29"), closedAt: at("2026-09-30"), outcome: "wont_do" });
    await flowTodo({ filedAt: at("2026-09-30") });
    const s = await build(deps);
    expect(s.flow.weeks.map((w) => w.monday)).toEqual(s.withoutYou.weeks.map((w) => w.monday));
    expect(s.flow.weeks.map((w) => [w.filed, w.done, w.wontDo])).toEqual([
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
      [1, 0, 0],
      [3, 2, 1],
    ]);
    // Open now is the board's, whatever week is shown.
    expect(s.flow.openNow).toBe(1);
    expect((await build(deps, { week: "2026-09-21" })).flow.openNow).toBe(1);
  });

  it("splits lead time at the first Do, each a median of its own, over done todos that had one", async () => {
    const { deps, flowTodo } = await board();
    // 3 h: an hour waiting, two working.
    await flowTodo({ filedAt: at("2026-09-29", 9), firstDoAt: at("2026-09-29", 10), closedAt: at("2026-09-29", 12) });
    // 49 h: two days waiting, an hour working.
    await flowTodo({ filedAt: at("2026-09-28"), firstDoAt: at("2026-09-30"), closedAt: at("2026-09-30", 13) });
    // 48 h: started at once, two days working.
    await flowTodo({ filedAt: at("2026-09-29"), firstDoAt: at("2026-09-29"), closedAt: at("2026-10-01") });
    // Not over the medians: done with no Do, and won't do.
    await flowTodo({ filedAt: at("2026-08-01"), closedAt: at("2026-09-29") });
    await flowTodo({ filedAt: at("2026-08-01"), firstDoAt: at("2026-08-02"), closedAt: at("2026-09-29"), outcome: "wont_do" });
    const w = flowWeek(await build(deps));
    expect(w.done).toBe(4);
    expect(w.led).toBe(3);
    expect(w.leadMs).toBe(48 * H);
    // Medians don't add up: 1 h and 2 h against 48 h.
    expect(w.waitingMs).toBe(1 * H);
    expect(w.workingMs).toBe(2 * H);
  });

  it("has no medians in a week where no todo that had a Do closed done, never zero", async () => {
    const { deps, flowTodo } = await board();
    await flowTodo({ filedAt: at("2026-09-21"), firstDoAt: at("2026-09-22"), closedAt: at("2026-09-23") });
    await flowTodo({ filedAt: at("2026-09-29"), closedAt: at("2026-09-30") });
    const s = await build(deps);
    expect(flowWeek(s)).toMatchObject({ done: 1, led: 0, leadMs: null, waitingMs: null, workingMs: null });
    expect(s.flow.weeks[4]).toMatchObject({ led: 1, leadMs: 48 * H, waitingMs: 24 * H, workingMs: 24 * H });
  });

  it("keeps to the product picked, open now included", async () => {
    const { deps, flowTodo, gadget } = await board();
    await flowTodo({ filedAt: at("2026-09-29"), firstDoAt: at("2026-09-29", 13), closedAt: at("2026-09-29", 14) });
    await flowTodo({ filedAt: at("2026-09-29"), product: gadget });
    await flowTodo({ filedAt: at("2026-09-29"), product: gadget, closedAt: at("2026-09-30"), outcome: "wont_do" });
    const s = await build(deps, { productId: gadget.id });
    expect(flowWeek(s)).toMatchObject({ filed: 2, done: 0, wontDo: 1, led: 0 });
    expect(s.flow.openNow).toBe(1);
    // A client's open todos are its products' added up (AFK-830).
    expect((await build(deps, { productIds: [gadget.id] })).flow.openNow).toBe(1);
    expect((await build(deps)).flow.openNow).toBe(1);
    expect(flowWeek(await build(deps))).toMatchObject({ filed: 3, done: 1, wontDo: 1, led: 1, leadMs: 2 * H });
  });
});

describe("unit cost", () => {
  const kind = (s: Awaited<ReturnType<typeof build>>, k: string) => s.unitCost.kinds.find((r) => r.kind === k)!;

  it("takes each kind's median over the todos done in each week, a todo's cost being all its sessions'", async () => {
    const { deps, doneTodo } = await board();
    await doneTodo("feature", at("2026-09-29"), [2, 3]);
    await doneTodo("feature", at("2026-09-30"), [9]);
    await doneTodo("feature", at("2026-10-01", 9), [1]);
    await doneTodo("feature", at("2026-10-01", 10), [20]);
    await doneTodo("feature", at("2026-08-25"), [27.1]);
    await doneTodo("defect", at("2026-09-22"), [4]);
    const s = await build(deps);
    expect(s.unitCost.kinds.map((r) => r.kind)).toEqual(["feature", "defect", "debt", "proof", "research"]);
    // 1, 5, 9, 20: an even count takes the middle two's mean.
    expect(kind(s, "feature").medians).toEqual([27.1, null, null, null, null, 7]);
    expect(kind(s, "feature").counts).toEqual([1, 0, 0, 0, 0, 4]);
    // A kind with nothing done in a week is a dash, never $0.
    expect(kind(s, "defect").medians).toEqual([null, null, null, null, 4, null]);
    expect(kind(s, "proof").medians.every((m) => m === null)).toBe(true);
  });

  it("charges a todo every row Spend puts on it, evals included, all time", async () => {
    const { store, deps, doneTodo, widget } = await board();
    const todo = await doneTodo("debt", at("2026-09-29"), [3]);
    // Spent weeks before it closed, and on an eval that names the todo.
    const early = await store.createSession("todo", todo.id, "Do", "do");
    await store.recordSpend({ source: "session", accountId: "default", sessionId: early.id, costUsd: 4, at: at("2026-07-01") });
    await store.recordSpend({ source: "eval", accountId: "default", costUsd: 2, todoId: todo.id, productId: widget.id, at: at("2026-09-29") });
    expect(kind(await build(deps), "debt").medians[5]).toBe(9);
  });

  it("leaves out a done todo with no spend of its own, and one with no kind", async () => {
    const { deps, doneTodo } = await board();
    await doneTodo("proof", at("2026-09-29"), []);
    await doneTodo("proof", at("2026-09-29"), [6]);
    await doneTodo(null, at("2026-09-29"), [100]);
    const s = await build(deps);
    expect(kind(s, "proof").counts[5]).toBe(1);
    expect(kind(s, "proof").medians[5]).toBe(6);
  });

  it("keeps to the product picked", async () => {
    const { deps, doneTodo, gadget } = await board();
    await doneTodo("feature", at("2026-09-29"), [2]);
    await doneTodo("feature", at("2026-09-29"), [8], gadget);
    expect(kind(await build(deps), "feature").medians[5]).toBe(5);
    expect(kind(await build(deps, { productId: gadget.id }), "feature").medians[5]).toBe(8);
  });

  it("groups the week's spend as Spend does, with last week's share beside it", async () => {
    const { store, deps, doneTodo, widget } = await board();
    await doneTodo("feature", at("2026-09-29"), [80]);
    const explore = await store.createSession("product", widget.id, "Explore");
    await store.recordSpend({ source: "session", accountId: "default", sessionId: explore.id, costUsd: 12, at: at("2026-09-30") });
    await store.recordClassifierSpend({ accountId: "default", classifier: "rest-verdict", model: "haiku", cumUsd: 1, productId: widget.id, at: at("2026-09-29") });
    // Last week: $9 of sessions and $1 of evals.
    const before = await store.createSession("product", widget.id, "Explore");
    await store.recordSpend({ source: "session", accountId: "default", sessionId: before.id, costUsd: 9, at: at("2026-09-23") });
    await store.recordSpend({ source: "eval", accountId: "default", costUsd: 1, at: at("2026-09-23"), productId: widget.id, label: "suite" });

    expect((await build(deps)).unitCost.overhead).toEqual({
      sessionsUsd: 92,
      otherUsd: 1,
      lastWeekShare: 0.1,
    });
  });

  it("cuts a client's overhead to its products (AFK-830)", async () => {
    const { store, deps, widget, gadget } = await board();
    await store.recordSpend({ source: "eval", accountId: "default", costUsd: 5, at: at("2026-09-29"), productId: widget.id, label: "suite" });
    await store.recordSpend({ source: "eval", accountId: "default", costUsd: 3, at: at("2026-09-29"), productId: gadget.id, label: "suite" });
    const sprocket = await store.createProduct("Sprocket");
    await store.recordSpend({ source: "eval", accountId: "default", costUsd: 7, at: at("2026-09-29"), productId: sprocket.id, label: "suite" });

    expect((await build(deps, { productIds: [widget.id, gadget.id] })).unitCost.overhead).toMatchObject({ otherUsd: 8 });
    expect((await build(deps, { productId: gadget.id })).unitCost.overhead.otherUsd).toBe(3);
  });

  it("counts a client's own client-wide sessions in its overhead, and no other client's (AFK-914)", async () => {
    const { store, deps, widget } = await board();
    await store.recordSpend({ source: "eval", accountId: "default", costUsd: 5, at: at("2026-09-29"), productId: widget.id, label: "suite" });
    const mine = await store.createSession("client", PERSONAL_CLIENT_ID, "Weigh things");
    await store.recordSpend({ source: "session", accountId: "default", sessionId: mine.id, costUsd: 4, at: at("2026-09-30") });
    const elsewhere = await store.createClient("Elsewhere");
    const theirs = await store.createSession("client", elsewhere.id, "Weigh theirs");
    await store.recordSpend({ source: "session", accountId: "default", sessionId: theirs.id, costUsd: 7, at: at("2026-09-30") });

    expect(
      (await build(deps, { productIds: [widget.id], clientId: PERSONAL_CLIENT_ID })).unitCost.overhead,
    ).toMatchObject({ sessionsUsd: 4, otherUsd: 5 });
    // At a product, the client's own work is not the product's.
    expect((await build(deps, { productId: widget.id })).unitCost.overhead.sessionsUsd).toBe(0);
    expect((await build(deps)).unitCost.overhead.sessionsUsd).toBe(11);
  });

  it("has no share for a last week that spent nothing", async () => {
    const { deps } = await board();
    expect((await build(deps)).unitCost.overhead.lastWeekShare).toBeNull();
  });
});

/* AFK-464, Decided 8: asks filed by wall, closed done, and handed back, week by week. */
describe("asks", () => {
  it("counts filed by wall, done, and handed back with how many were yours", async () => {
    const { widget, gadget, deps } = await board();
    const ask = (o: Partial<Todo>) =>
      ({
        productId: widget.id,
        hold: "ask",
        state: "open",
        outcome: null,
        closedAt: null,
        handedBackAt: null,
        handedBackBy: null,
        sentBackAt: null,
        sentBackReason: null,
        askRaisedAt: null,
        clickOp: null,
        askWorking: null,
        createdAt: at("2026-09-29"),
        ...o,
      }) as Todo;
    const wall = (w: AskWorking["wall"]) => ({ wall: w, platform: "Stripe", why: "w", tried: "t" });
    const asks = [
      ask({ askWorking: wall("not_invited") }),
      ask({ askWorking: wall("physical"), state: "closed", outcome: "done", closedAt: at("2026-09-30") }),
      // Filed the week before, handed back this week by the user: the hold came off, the wall stayed.
      ask({ createdAt: at("2026-09-22"), hold: null, askWorking: wall("named_person"), handedBackAt: at("2026-09-30"), handedBackBy: "user" }),
      ask({ hold: null, handedBackAt: at("2026-10-01", 9), handedBackBy: "ops_manager" }),
      ask({ productId: gadget.id, askWorking: wall("physical") }),
      // Closed won't do: not done.
      ask({ state: "closed", outcome: "wont_do", closedAt: at("2026-09-30") }),
    ];
    const withAsks: MetricsScreenDeps = { ...deps, asksBetween: async () => asks };
    const weeks = (await build(withAsks)).asks.weeks;
    expect(weeks).toHaveLength(6);
    const now = weeks[5];
    expect(now).toMatchObject({ monday: "2026-09-28", filed: 5, done: 1, handedBack: 2, handedBackByYou: 1 });
    expect(now.byWall).toEqual({ not_invited: 1, named_person: 0, identity_check: 0, physical: 2, none: 2 });
    expect(weeks[4]).toMatchObject({ filed: 1, handedBack: 0 });
    expect(weeks[4].byWall.named_person).toBe(1);
    const one = (await build(withAsks, { productId: gadget.id })).asks.weeks[5];
    expect(one).toMatchObject({ filed: 1, done: 0, handedBack: 0 });
  });
});

/* AFK-864: sent back and declined count beside handed back. */
describe("asks sent back and declined", () => {
  it("counts each ask's last send-back in its week, and a won't-do as declined only where you closed it", async () => {
    const { widget, deps } = await board();
    const ask = (id: string, o: Partial<Todo>) =>
      ({
        id,
        productId: widget.id,
        hold: "ask",
        state: "open",
        outcome: null,
        closedAt: null,
        handedBackAt: null,
        handedBackBy: null,
        sentBackAt: null,
        sentBackReason: null,
        askRaisedAt: null,
        clickOp: null,
        askWorking: null,
        createdAt: at("2026-09-22"),
        ...o,
      }) as Todo;
    const asks = [
      ask("a", { sentBackAt: at("2026-09-30") }),
      // Raised again since: still a send-back in its week.
      ask("b", { sentBackAt: at("2026-09-29"), askRaisedAt: at("2026-09-30") }),
      ask("c", { sentBackAt: at("2026-09-23") }),
      ask("d", { state: "closed", outcome: "wont_do", closedAt: at("2026-09-30") }),
      ask("e", { state: "closed", outcome: "wont_do", closedAt: at("2026-09-30") }),
    ];
    const withAsks: MetricsScreenDeps = {
      ...deps,
      asksBetween: async () => asks,
      todoClosers: async (ids) => new Map(ids.filter((id) => id === "d").map((id) => [id, "user"])),
    };
    const weeks = (await build(withAsks)).asks.weeks;
    expect(weeks[5]).toMatchObject({ sentBack: 2, declined: 1 });
    expect(weeks[4]).toMatchObject({ sentBack: 1, declined: 0 });
  });
});

/* AFK-566: the questions that handed the user an act, by wall, beside the asks. */
describe("hand-overs", () => {
  it("counts the hand-overs put to you by wall", async () => {
    const { widget, gadget, deps } = await board();
    const ev = (type: "hand_put", day: string, o: { wall?: string; productId?: string } = {}) => ({
      type,
      at: at(day),
      wall: o.wall ?? "named_person",
      productId: o.productId ?? widget.id,
    });
    const hands = [
      ev("hand_put", "2026-09-29"),
      ev("hand_put", "2026-09-29", { wall: "not_invited" }),
      ev("hand_put", "2026-09-30", { wall: "not_invited", productId: gadget.id }),
      ev("hand_put", "2026-09-23", { wall: "physical" }),
    ];
    const withHands: MetricsScreenDeps = {
      ...deps,
      handEventsBetween: async (from, to) => hands.filter((h) => h.at >= from && h.at < to),
    };
    const weeks = (await build(withHands)).asks.weeks;
    expect(weeks[5]).toMatchObject({ handsPut: 3 });
    expect(weeks[5].handsByWall).toEqual({ not_invited: 2, named_person: 1, identity_check: 0, physical: 0 });
    expect(weeks[4]).toMatchObject({ handsPut: 1 });
    expect((await build(withHands, { productId: gadget.id })).asks.weeks[5]).toMatchObject({ handsPut: 1 });
  });

  it("reads them from any session's events, placed on its product, and no answer to one", async () => {
    const { store, widget } = await board();
    const todo = await store.createTodo(widget.id, "Request the entitlement", { creator: "human" } as never);
    const doRow = await store.createSession("todo", todo.id, "Do", "do");
    const pmRow = await store.createSession("product", widget.id, "Ops", "ops_manager");
    await store.appendSessionEvent(doRow.id, "hand_put", { question: "q", wall: "named_person", via: "card" });
    // An answer recorded before AFK-682 took the one-click reply away is not a hand-over.
    await store.appendSessionEvent(doRow.id, "hand_answered", { question: "q", wall: "named_person", drive: true });
    await store.appendSessionEvent(pmRow.id, "hand_put", { question: "r", wall: "physical", via: "stored" });
    const read = await store.handEventsBetween("2000-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z");
    expect(read.map(({ type, wall, productId }) => ({ type, wall, productId }))).toEqual([
      { type: "hand_put", wall: "named_person", productId: widget.id },
      { type: "hand_put", wall: "physical", productId: widget.id },
    ]);
  });
});

describe("verify (AFK-1748)", () => {
  it("reads send-back rate, rounds per change and Verify cost per done todo by the week each ended in", async () => {
    const { store, deps, doneTodo, widget, gadget } = await board();
    const round = (todoId: string, state: "passed" | "sent_back", endedAt: string, productId = widget.id, repoName = "w") =>
      ({ todoId, productId, repoName, state, endedAt });
    // One change took three rounds, the first of them last week; another passed at once; gadget's is out of scope.
    const rounds = [
      round("a", "sent_back", at("2026-09-24")),
      round("a", "sent_back", at("2026-09-29")),
      round("a", "passed", at("2026-09-30")),
      round("b", "passed", at("2026-09-30", 13)),
      round("c", "sent_back", at("2026-09-30"), gadget.id),
    ];
    const withRounds: MetricsScreenDeps = { ...deps, verdictRoundsFor: async () => rounds };

    // Two done todos had a Verify, costing $2 and $4; one had none and is left out.
    for (const usd of [2, 4]) {
      const todo = await doneTodo("feature", at("2026-09-30"), [5]);
      const doSession = await store.createSession("todo", todo.id, "Do", "do");
      const verify = await store.createSession("product", widget.id, "Verify", "verify");
      const v = await store.createVerification({
        productId: widget.id, todoId: todo.id, doSessionId: doSession.id, repoName: "w", branch: "b",
        headSha: "a".repeat(40), patchId: `p${usd}`, messagesId: "m".repeat(64), round: 1, proof: "", disputes: [], rulings: [],
      });
      await store.startVerification(v.id, verify.id);
      await store.recordSpend({ source: "session", accountId: "default", sessionId: verify.id, costUsd: usd, at: at("2026-09-30") });
    }
    await doneTodo("feature", at("2026-09-30"), [5]);

    const s = await build(withRounds, { productId: widget.id });
    const week = s.verify.weeks[5];
    expect(week).toMatchObject({ current: true, rounds: 3, sentBack: 1, passed: 2, passedRounds: 4, verifiedDone: 2, costMedianUsd: 3 });
    expect(s.verify.weeks[4]).toMatchObject({ rounds: 1, sentBack: 1, passed: 0, costMedianUsd: null });
    // A todo's Verify is part of what it cost: $7, $9 and $5.
    expect(s.unitCost.kinds.find((k) => k.kind === "feature")!.medians[5]).toBe(7);
    expect((await build(withRounds)).verify.weeks[5]).toMatchObject({ rounds: 4, sentBack: 2 });
  });
});
