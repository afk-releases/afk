import { describe, expect, it } from "vitest";
import { openStore } from "./store";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { spendFigureFrom } from "./spend-figure";
import { formatUsd, spendRest } from "./spend-format";
import { TEST_DB } from "./store/test-store";

/**
 * What the todo, epic and exploration panes say a piece of work cost (AFK-318).
 * The arithmetic is AFK-315's and AFK-316's and is tested there; this is that
 * the figure asks them the right question — over the work's whole life, on
 * the right rows — and carries what they answer.
 */
const R1 = "2026-09-14T21:00:00.000Z";
const R2 = "2026-09-21T21:00:00.000Z";
const NOW = "2026-09-18T12:00:00.000Z";
const SOCK = "/tmp/cc-socks/1.sock";

async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("Widget");
  const todo = await store.createTodo(product.id, "A thing", BY_HUMAN);
  return { store, product, todo };
}

/**
 * Give a window a rate of its own: two readings `points` apart, with `dollars`
 * of somebody else's work between them, so a point costs dollars ÷ points.
 */
async function priceWindow(
  store: Awaited<ReturnType<typeof board>>["store"],
  resetsAt: string,
  dollars: number,
  points: number,
) {
  const start = Date.parse(resetsAt) - 7 * 24 * 3600 * 1000;
  const iso = (ms: number) => new Date(start + ms).toISOString();
  await store.recordLimitReading({ accountId: "default", at: iso(0), window: "seven_day", resetsAt, utilization: 0 });
  await store.recordLimitReading({ accountId: "default", at: iso(6 * 24 * 3600 * 1000), window: "seven_day", resetsAt, utilization: points / 100 });
  const product = await store.createProduct(`Pricing ${resetsAt}`);
  const todo = await store.createTodo(product.id, "Pricing", BY_HUMAN);
  const pricer = await store.createSession("todo", todo.id, "Do");
  await turn(store, pricer.id, iso(60_000), dollars);
}

/** Charge one turn to a session. */
async function turn(store: Awaited<ReturnType<typeof board>>["store"], sessionId: string, at: string, cum: number) {
  const r = await store.appendSessionEvent(sessionId, "sdk", { type: "result", total_cost_usd: cum });
  await store.recordTurnSpend({ accountId: "default", sessionId, eventSeq: r.seq, at, cumUsd: cum, cliProcess: SOCK });
}

describe("spendFigureFrom", () => {
  it("is null with nothing recorded — the pane then says nothing", async () => {
    const { store, todo } = await board();
    expect(await spendFigureFrom(store, { todoId: todo.id }, NOW)).toBeNull();
    // ...and for one todo when the ledger holds another's.
    const other = await store.createTodo(todo.productId, "Other", BY_HUMAN);
    const s = await store.createSession("todo", other.id, "Do");
    await turn(store, s.id, "2026-09-16T00:00:00.000Z", 5);
    expect(await spendFigureFrom(store, { todoId: todo.id }, NOW)).toBeNull();
  });

  it("prices a todo's whole life, across windows, and says how many sessions", async () => {
    const { store, todo } = await board();
    // Each window's rate counts everything spent in it, the todo's own work
    // included: $20 over 10 points ($2 a point) in the one ending R1, $40
    // over 10 ($4 a point) in the one ending R2.
    await priceWindow(store, R1, 10, 10);
    await priceWindow(store, R2, 20, 10);
    const a = await store.createSession("todo", todo.id, "Do");
    const b = await store.createSession("todo", todo.id, "Do");
    await turn(store, a.id, "2026-09-10T00:00:00.000Z", 10); // 5 points in the first window
    await turn(store, b.id, "2026-09-16T00:00:00.000Z", 20); // 5 points in the second
    const figure = (await spendFigureFrom(store, { todoId: todo.id }, NOW))!;
    expect(figure.costUsd).toBeCloseTo(30);
    expect(figure.percent).toBeCloseTo(10);
    expect(figure.approx).toBe(false);
    expect(figure.sessions).toBe(2);
    // Some of it was spent before the week now running began.
    expect(figure.thisWeek).toBe(false);
  });

  it("counts a session once though its turns fall in two windows", async () => {
    const { store, todo } = await board();
    await priceWindow(store, R1, 10, 10);
    await priceWindow(store, R2, 20, 10);
    const s = await store.createSession("todo", todo.id, "Do");
    await turn(store, s.id, "2026-09-10T00:00:00.000Z", 10);
    await turn(store, s.id, "2026-09-16T00:00:00.000Z", 30);
    expect((await spendFigureFrom(store, { todoId: todo.id }, NOW))!.sessions).toBe(1);
  });

  it("says this week only when every row fell in the window now running", async () => {
    const { store, todo } = await board();
    await priceWindow(store, R2, 20, 10);
    const s = await store.createSession("todo", todo.id, "Do");
    await turn(store, s.id, "2026-09-16T00:00:00.000Z", 20);
    expect((await spendFigureFrom(store, { todoId: todo.id }, NOW))!.thisWeek).toBe(true);
  });

  it("counts an eval run the todo's session started, though it is not a session's turn", async () => {
    const { store, todo } = await board();
    await priceWindow(store, R1, 10, 10);
    const s = await store.createSession("todo", todo.id, "Do");
    await turn(store, s.id, "2026-09-10T00:00:00.000Z", 10);
    await store.recordSpend({
      source: "eval",
      at: "2026-09-10T01:00:00.000Z",
      costUsd: 5,
      sessionId: s.id,
      todoId: todo.id,
      productId: todo.productId,
      label: "afk · 6 cases",
    });
    const figure = (await spendFigureFrom(store, { todoId: todo.id }, NOW))!;
    expect(figure.costUsd).toBeCloseTo(15);
    // The eval names the session that started it; it is still one session.
    expect(figure.sessions).toBe(1);
  });

  it("marks a share priced on a borrowed rate", async () => {
    const { store, todo } = await board();
    await priceWindow(store, R1, 10, 10); // $1 a point
    // One reading in the window now running: too little to price it, so it
    // borrows the rate above.
    await store.recordLimitReading({ accountId: "default", at: "2026-09-15T00:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.1 });
    const s = await store.createSession("todo", todo.id, "Do");
    await turn(store, s.id, "2026-09-16T00:00:00.000Z", 20);
    const figure = (await spendFigureFrom(store, { todoId: todo.id }, NOW))!;
    expect(figure.approx).toBe(true);
    expect(figure.percent).toBeCloseTo(20);
  });

  it("draws the dollars alone where no reading has ever been stored", async () => {
    const { store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await turn(store, s.id, "2026-09-16T00:00:00.000Z", 12);
    expect(await spendFigureFrom(store, { todoId: todo.id }, NOW)).toEqual({
      costUsd: 12,
      percent: null,
      approx: true,
      sessions: 1,
      thisWeek: false,
    });
  });

  it("sums an epic over its members, and never over an exploration's todos", async () => {
    const { store, product, todo } = await board();
    await priceWindow(store, R1, 10, 10);
    const epic = await store.createEpic({ productId: product.id, title: "Group" });
    await store.setTodoEpic(BY_PLATFORM, todo.id, epic.id);
    const exploration = await store.createSession("product", product.id, "Plan");
    const onTodo = await store.createSession("todo", todo.id, "Do");
    await turn(store, onTodo.id, "2026-09-10T01:00:00.000Z", 4);
    await turn(store, exploration.id, "2026-09-10T02:00:00.000Z", 50);
    const figure = (await spendFigureFrom(store, { epicId: epic.id }, NOW))!;
    expect(figure.costUsd).toBeCloseTo(4);
    expect(figure.sessions).toBe(1);
    // An exploration is its own session's figure, whatever it filed.
    expect((await spendFigureFrom(store, { sessionId: exploration.id }, NOW))!.costUsd).toBeCloseTo(50);
    expect((await spendFigureFrom(store, { todoId: todo.id }, NOW))!.costUsd).toBeCloseTo(4);
  });
});

describe("spendRest", () => {
  const figure = { costUsd: 178.87, percent: 5.3, approx: true, sessions: 5, thisWeek: false };
  it("reads as dollars and sessions, with no share of the limit (AFK-914)", () => {
    expect(formatUsd(figure.costUsd)).toBe("$178.87");
    expect(spendRest(figure, { sessions: true })).toBe("5 sessions");
    expect(spendRest({ ...figure, sessions: 1 }, { sessions: true })).toBe("1 session");
  });
  it("says nothing where it is asked for no sessions or has none", () => {
    expect(spendRest(figure, { sessions: false })).toBe("");
    expect(spendRest({ ...figure, sessions: 0 }, { sessions: true })).toBe("");
  });
  it("writes a sliver of a dollar as one", () => {
    expect(formatUsd(0.001)).toBe("<$0.01");
    expect(formatUsd(1234.5)).toBe("$1,234.50");
  });
});
