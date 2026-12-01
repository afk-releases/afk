import { describe, expect, it } from "vitest";
import { openStore, PERSONAL_CLIENT_ID } from "./store";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { buildSpendScreen, type SpendScope, type SpendScreenDeps } from "./spend-screen";
import { TEST_DB } from "./store/test-store";
import { readPools } from "./pool-read";

/**
 * The Spend screen's read (AFK-317), over a board of its own.
 *
 * One window, read at its start and its end, so the window exists to step
 * through; every figure on the screen is dollars (AFK-914). Turn times are
 * noon UTC, so the local day they fall on is the same in every timezone this
 * runs in.
 */
const R1 = "2026-09-14T21:00:00.000Z";
const R2 = "2026-09-21T21:00:00.000Z";
const R3 = "2026-09-28T21:00:00.000Z";
const NOW = "2026-09-19T12:00:00.000Z";

const result = (cum: number) => ({ type: "result", total_cost_usd: cum });
const init = { type: "system", subtype: "init", messaging_socket_path: "/tmp/cc-socks/1.sock" };

async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("Widget");
  const todo = await store.createTodo(product.id, "A thing worth doing", BY_HUMAN);
  const deps: SpendScreenDeps = {
    ...store,
    pools: () => readPools(Date.parse(NOW), { store }),
    hrefs: {
      todo: (productId, ref) => `/p/${productId}/t/${ref}`,
      epic: (productId, ref) => `/p/${productId}/e/${ref}`,
      exploration: (id) => `/explorations?session=${id}`,
    },
  };
  /** One turn's cost, at a moment, on a session. */
  let cum = new Map<string, number>();
  const turn = async (sessionId: string, usd: number, at: string) => {
    const total = (cum.get(sessionId) ?? 0) + usd;
    cum.set(sessionId, total);
    await store.appendSessionEvent(sessionId, "sdk", init);
    const r = await store.appendSessionEvent(sessionId, "sdk", result(total));
    await store.recordTurnSpend({ accountId: "default", sessionId, eventSeq: r.seq, at, cumUsd: total, cliProcess: "/tmp/cc-socks/1.sock" });
  };
  /** The window's own readings: 0 at the start, 50% at the end, so $50 is $1 a point. */
  const read = async () => {
    await store.recordLimitReading({ accountId: "default", at: "2026-09-14T22:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: "default", at: "2026-09-21T20:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.5 });
  };
  return { store, product, todo, deps, turn, read };
}

/** A week with each kind in it: $30 todo, $10 + $4 exploration, $5 eval, $1 classifier. */
async function busyWeek() {
  const b = await board();
  const { store, product, todo, turn, read } = b;
  await read();
  const doSession = await store.createSession("todo", todo.id, "Do");
  const explore = await store.createSession("product", product.id, "Explore");
  const clientExplore = await store.createSession("client", PERSONAL_CLIENT_ID, "Weigh things");
  await turn(doSession.id, 30, "2026-09-16T12:00:00.000Z");
  await turn(explore.id, 10, "2026-09-17T12:00:00.000Z");
  await turn(clientExplore.id, 4, "2026-09-17T13:00:00.000Z");
  await store.recordSpend({
    source: "eval",
    accountId: "default",
    costUsd: 5,
    at: "2026-09-18T12:00:00.000Z",
    sessionId: doSession.id,
    todoId: todo.id,
    productId: product.id,
    label: "afk · 6 cases, 36 runs · with-without",
  });
  await store.recordClassifierSpend({
    accountId: "default",
    classifier: "rest-verdict",
    model: "haiku",
    cumUsd: 1,
    productId: product.id,
    at: "2026-09-18T13:00:00.000Z",
  });
  return { ...b, doSession, explore, clientExplore };
}

describe("buildSpendScreen", () => {
  it("cuts a week by kind, in dollars", async () => {
    const { deps } = await busyWeek();
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(s.window).toEqual({
      startsAt: R1,
      resetsAt: R2,
      current: true,
      totalUsd: 50,
      busiestDay: { day: "2026-09-16", usd: 30 },
    });
    expect(s.kinds.todos).toMatchObject({ usd: 30, count: 1 });
    expect(s.kinds.explorations).toMatchObject({ usd: 14, count: 2 });
    // Other counts ledger rows: an eval and a classifier have no session.
    expect(s.kinds.other).toMatchObject({ usd: 6, count: 2 });
    // No share of the limit anywhere on the screen (AFK-914).
    expect(JSON.stringify(s)).not.toMatch(/"(percent|approx|usdPerPoint|fiveHour)"/);
    expect(s.todoCount).toBe(1);
  });

  it("splits the week into Claude's kinds alone (AFK-925)", async () => {
    const { deps } = await busyWeek();
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(Object.keys(s.kinds)).toEqual(["todos", "explorations", "other"]);
    expect(Object.keys(s.days[0].kinds)).toEqual(["todos", "explorations", "other"]);
  });

  it("gives a todo the same total its pane does: its sessions plus an eval they started", async () => {
    const { deps, todo } = await busyWeek();
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(s.todos).toHaveLength(1);
    expect(s.todos[0]).toMatchObject({
      ref: todo.ref,
      title: "A thing worth doing",
      product: "Widget",
      sessions: 1,
      usd: 35,
      href: `/p/${todo.productId}/t/${todo.ref}`,
    });
  });

  it("lists explorations one to a row, and names a client's as the client's", async () => {
    const { deps, store, explore, clientExplore } = await busyWeek();
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    const own = s.explorations.find((e) => e.href === `/explorations?session=${explore.id}`);
    const client = s.explorations.find((e) => e.href === `/explorations?session=${clientExplore.id}`);
    expect(own).toMatchObject({ product: "Widget", client: null, sessions: 1, usd: 10 });
    expect(client).toMatchObject({
      product: null,
      client: (await store.getClient(PERSONAL_CLIENT_ID))!.name,
      usd: 4,
    });
    expect(s.explorations.map((e) => e.usd)).toEqual([10, 4]);
  });

  it("says where each thing sits by product, and gives spend that belongs to none its own row", async () => {
    const { deps } = await busyWeek();
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(s.products.map((p) => [p.name, p.usd, p.sessions])).toEqual([
      // $30 + $10 + the eval's $5 + the classifier's $1; sessions are the
      // todos' and the explorations' only.
      ["Widget", 46, 2],
      ["No product", 4, 1],
    ]);
    expect(s.products[0].kinds.other).toBeCloseTo(6);
    expect(s.products[1].productId).toBeNull();
  });

  it("lists an eval run by itself and a classifier once for the window", async () => {
    const { deps, store, todo } = await busyWeek();
    // Two more rest verdicts and a second model: still one row each.
    for (const model of ["haiku", "haiku", "sonnet"]) {
      await store.recordClassifierSpend({
        accountId: "default",
        classifier: "rest-verdict",
        model,
        cumUsd: 0.5,
        at: "2026-09-18T14:00:00.000Z",
      });
    }
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    const evals = s.other.filter((r) => r.source === "eval");
    expect(evals).toHaveLength(1);
    expect(evals[0]).toMatchObject({
      title: "afk · 6 cases, 36 runs · with-without",
      startedFrom: todo.ref,
      product: "Widget",
      usd: 5,
    });
    const classifiers = s.other.filter((r) => r.source === "classifier");
    // A tier change splits the line rather than blending two rates.
    expect(classifiers.map((r) => [r.title, r.model, r.calls])).toEqual(
      expect.arrayContaining([
        ["Rest verdict", "haiku", 3],
        ["Rest verdict", "sonnet", 1],
      ]),
    );
    expect(classifiers).toHaveLength(2);
  });

  it("lists a standing role once for the window, by job, beside the classifiers (AFK-345)", async () => {
    const { deps, store, product, turn } = await busyWeek();
    const pm = await store.createSession("product", product.id, "PM wake", "product_manager");
    await turn(pm.id, 2, "2026-09-18T15:00:00.000Z");
    // A second product_manager wake the same window sums into the one row.
    const pm2 = await store.createSession("product", product.id, "PM wake 2", "product_manager");
    await turn(pm2.id, 1, "2026-09-18T16:00:00.000Z");

    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    const roles = s.other.filter((r) => r.source === "role");
    expect(roles).toHaveLength(1);
    expect(roles[0]).toMatchObject({
      title: "Product manager",
      model: null,
      product: null,
      calls: 2,
      usd: 3,
    });
    // A role session's own dollars still count as an exploration in the
    // by-kind summary — this is a further cut of that same money, not a
    // third bucket.
    expect(s.kinds.explorations.usd).toBeCloseTo(17);
  });

  it("lists a Verify by what it reviewed: a Do's change, a plan, a range (AFK-1894)", async () => {
    const { deps, store, product, todo, doSession, explore, turn } = await busyWeek();
    const ofDo = await store.createSession("product", product.id, "Verify", "verify");
    const v = await store.createVerification({
      productId: product.id, todoId: todo.id, doSessionId: doSession.id, repoName: "w", branch: "b",
      headSha: "a".repeat(40), patchId: "p", messagesId: "m".repeat(64), round: 1, proof: "", disputes: [], rulings: [],
    });
    await store.startVerification(v.id, ofDo.id);
    const ofPlan = await store.createSession("product", product.id, "Verify plan", "verify");
    const pv = await store.createPlanVerification({
      productId: product.id, explorationSessionId: explore.id, docId: "d", designId: null,
      contentKey: "k", round: 1, context: "", rulings: [],
    });
    await store.setPlanVerificationSession(pv.id, ofPlan.id);
    const ofRange = await store.createSession("product", product.id, "Verify range", "verify");
    const rr = await store.createRangeReview({
      productId: product.id, chain: "hub", target: "hub", ranges: [{ repo: "w", from: "a", to: "b", commits: 1 }], askedBy: null,
    });
    await store.startRangeReviewRow(rr.id, ofRange.id);
    await turn(ofDo.id, 1, "2026-09-18T15:00:00.000Z");
    await turn(ofPlan.id, 2, "2026-09-18T15:10:00.000Z");
    await turn(ofRange.id, 4, "2026-09-18T15:20:00.000Z");

    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    // A Verify is a session of a job, no role (AFK-10927, folded into AFK-10942).
    const sessions = Object.fromEntries(s.other.filter((r) => r.source === "session").map((r) => [r.title, r.usd]));
    expect(sessions).toEqual({ "Do Verify": 1, "Plan Verify": 2, "Release Verify": 4 });
    expect(s.other.filter((r) => r.source === "role").map((r) => r.title)).toEqual([]);
    // A Do's Verify spends on its todo; a plan's and a release's on none.
    expect(s.kinds.todos.usd).toBeCloseTo(31);
    expect(s.kinds.explorations.usd).toBeCloseTo(20);
  });

  it("lists afk's go-ahead check as a session, its turns booked to the Do's todo (AFK-10942)", async () => {
    const { deps, store, product, todo, turn } = await busyWeek();
    const check = await store.createSession("product", product.id, `Go-ahead check for ${todo.ref}`, "go_ahead");
    // The wake its route writes names the todo, as a manager's answer's does (AFK-1945).
    await store.appendSessionEvent(check.id, "questions_routed", { todo: todo.ref, questions: ["Build it so?"], headers: [null], check: true, paths: [] });
    await turn(check.id, 3, "2026-09-18T15:30:00.000Z");

    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(s.other.filter((r) => r.source === "session").map((r) => [r.title, r.usd, r.calls])).toEqual([["Go-ahead check", 3, 1]]);
    // On the todo, never a row of its own under Explorations (Decided 11).
    expect(s.kinds.todos.usd).toBeCloseTo(33);
    expect(s.kinds.explorations.usd).toBeCloseTo(14);
  });

  it("draws every local day of the window, the spend on its own day, and the busiest", async () => {
    const { deps } = await busyWeek();
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    // A window resets mid-day, so it touches seven days or eight — never fewer.
    expect(s.days.length).toBeGreaterThanOrEqual(7);
    expect(s.days.length).toBeLessThanOrEqual(8);
    const byDay = Object.fromEntries(s.days.map((d) => [d.day, d]));
    expect(byDay["2026-09-16"]).toMatchObject({ usd: 30, future: false });
    expect(byDay["2026-09-16"].kinds.todos).toBeCloseTo(30);
    expect(byDay["2026-09-17"].kinds.explorations).toBeCloseTo(14);
    expect(byDay["2026-09-18"].kinds.other).toBeCloseTo(6);
    // The days after NOW have not happened yet.
    expect(byDay["2026-09-21"].future).toBe(true);
    expect(s.window!.busiestDay!.day).toBe("2026-09-16");
    const sum = s.days.reduce((n, d) => n + d.usd, 0);
    expect(sum).toBeCloseTo(50);
  });

  it("cuts its days at the board's midnight, whatever the process's zone (AFK-8754)", async () => {
    const { deps } = await busyWeek();
    const was = process.env.TZ;
    process.env.TZ = "Pacific/Chatham";
    try {
      // R1 is 22:00 on 14 Sep in London and 09:45 on 15 Sep in Chatham: the columns are London's.
      const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
      expect(s.days.map((d) => d.day)).toEqual(["2026-09-14", "2026-09-15", "2026-09-16", "2026-09-17", "2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21"]);
      expect(s.days.find((d) => d.day === "2026-09-16")?.usd).toBe(30);
      expect(s.days.find((d) => d.day === "2026-09-19")?.future).toBe(false);
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });

  it("steps between windows, and defaults to the one now running", async () => {
    const { deps } = await busyWeek();
    const past = await buildSpendScreen(deps, { resetsAt: R2, now: "2026-09-22T12:00:00.000Z" });
    expect(past.window).toMatchObject({ current: false, resetsAt: R2 });
    expect(past.prev).toBeNull();
    expect(past.next).toBe(R3);

    const running = await buildSpendScreen(deps, { now: "2026-09-22T12:00:00.000Z" });
    expect(running.window).toMatchObject({ current: true, startsAt: R2, resetsAt: R3, totalUsd: 0, busiestDay: null });
    expect(running.prev).toBe(R2);
    expect(running.next).toBeNull();
    expect(running.todos).toEqual([]);
    expect(running.kinds.todos.usd).toBe(0);
  });

  it("names an unknown week as the running one", async () => {
    const { deps } = await busyWeek();
    const s = await buildSpendScreen(deps, { resetsAt: "2020-01-01T00:00:00.000Z", now: NOW });
    expect(s.window!.resetsAt).toBe(R2);
  });

  it("says so, rather than guess, when the account has never been read", async () => {
    const { deps, store, todo } = await board();
    const s = await store.createSession("todo", todo.id, "Do");
    await store.recordTurnSpend({ accountId: "default", sessionId: s.id, eventSeq: 1, cumUsd: 3, cliProcess: "p", at: "2026-09-16T12:00:00.000Z" });
    const screen = await buildSpendScreen(deps, { now: NOW });
    expect(screen.window).toBeNull();
    expect(screen.days).toEqual([]);
  });

  it("is right with nothing in Other", async () => {
    const { deps, turn, read, store, todo } = await board();
    await read();
    await turn((await store.createSession("todo", todo.id, "Do")).id, 10, "2026-09-16T12:00:00.000Z");
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(s.other).toEqual([]);
    expect(s.kinds.other).toEqual({ usd: 0, count: 0 });
  });

  it("shows a window the account never read in, in dollars all the same", async () => {
    const { deps, store, turn, todo, read } = await board();
    await read();
    const doing = await store.createSession("todo", todo.id, "Do");
    await turn(doing.id, 50, "2026-09-16T12:00:00.000Z");
    await turn(doing.id, 10, "2026-09-10T12:00:00.000Z");
    const s = await buildSpendScreen(deps, { resetsAt: R1, now: NOW });
    expect(s.window).toMatchObject({ resetsAt: R1, totalUsd: 10 });
    expect(s.kinds.todos.usd).toBeCloseTo(10);
  });

  it("rolls an epic's members into one row", async () => {
    const { deps, store, product, turn, read } = await board();
    await read();
    const epic = await store.createEpic({ productId: product.id, title: "A group" });
    const member = await store.createTodo(product.id, "A member", BY_HUMAN);
    await store.setTodoEpic(BY_PLATFORM, member.id, epic.id);
    await turn((await store.createSession("todo", member.id, "Do")).id, 8, "2026-09-16T12:00:00.000Z");
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(s.epics).toHaveLength(1);
    expect(s.epics[0]).toMatchObject({
      ref: epic.ref,
      title: "A group",
      sessions: 1,
      usd: 8,
      href: `/p/${product.id}/e/${epic.ref}`,
    });
  });
});

/*
 * AFK-840: a paid account has no window. It joins the switcher once its
 * ledger holds a row, and its view is London's calendar month, with its
 * budgets beside the month now running and guessed-rate dollars named apart.
 */
describe("a paid account's month", () => {
  async function paidBoard() {
    const b = await board();
    const paid = await b.store.createAccount(`Northwind API ${Math.random()}`, `/tokens/nw-${Math.random()}.json`, {
      provider: "anthropic",
    });
    await b.read();
    await b.turn((await b.store.createSession("todo", b.todo.id, "Do")).id, 3, "2026-09-16T12:00:00.000Z");
    await b.store.recordSpend({ source: "eval", accountId: paid.id, costUsd: 7, at: "2026-09-02T12:00:00.000Z", productId: b.product.id });
    await b.store.recordSpend({
      source: "eval",
      accountId: paid.id,
      costUsd: 5,
      guessedUsd: 2,
      at: "2026-09-18T12:00:00.000Z",
      productId: b.product.id,
    });
    await b.store.recordSpend({ source: "eval", accountId: paid.id, costUsd: 4, at: "2026-08-20T12:00:00.000Z", productId: b.product.id });
    return { ...b, paid };
  }

  it("lists every account with Claude spend, and shows a paid one's month in dollars", async () => {
    const { deps, paid } = await paidBoard();
    const screen = await buildSpendScreen(
      { ...deps, budgetOf: async () => null },
      { accountId: paid.id, now: NOW },
    );
    expect(screen.accounts.map((a) => a.id)).toEqual(expect.arrayContaining(["default", paid.id]));
    expect(screen.account?.id).toBe(paid.id);
    expect(screen.period).toBe("month");
    expect(screen.paid?.provider).toBe("anthropic");
    expect(screen.window).toMatchObject({ current: true, totalUsd: 12 });
    expect(screen.guessedUsd).toBe(2);
    expect(screen.days.length).toBe(30);
    expect(screen.days.find((d) => d.day === "2026-09-18")?.usd).toBe(5);
    expect(screen.prev).not.toBeNull();
    expect(screen.next).toBeNull();

    const august = await buildSpendScreen(deps, { accountId: paid.id, now: NOW, resetsAt: screen.prev });
    expect(august.window).toMatchObject({ current: false, totalUsd: 4 });
    expect(august.paid?.periods).toBeNull();
  });
});

// AFK-2047: a scripted account bills nothing, so a ledger row leaves it off the switcher.
it("leaves a scripted account with a spend row off the switcher", async () => {
  const b = await board();
  const scripted = await b.store.createAccount(`Fixture scripted ${Math.random()}`, `/tokens/s-${Math.random()}.json`, { provider: "scripted" });
  await b.read();
  await b.store.recordSpend({ source: "eval", accountId: scripted.id, costUsd: 1, at: "2026-09-18T12:00:00.000Z", productId: b.product.id });
  const screen = await buildSpendScreen(b.deps, { now: NOW });
  expect(screen.accounts.map((a) => a.id)).not.toContain(scripted.id);
});

describe("one Claude account at a time (AFK-429)", () => {
  async function twoAccounts() {
    const b = await busyWeek();
    const { store } = b;
    const client = await store.createClient("Acme");
    const account = await store.createAccount("Acme", "/tokens/acme.token");
    await store.setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const theirs = await store.createProduct("Acme Shop", { clientId: client.id });
    const todo = await store.createTodo(theirs.id, "Their thing", BY_HUMAN);
    const s = await store.createSession("todo", todo.id, "Do");
    const r = await store.appendSessionEvent(s.id, "sdk", result(20));
    await store.recordTurnSpend({
      accountId: account.id,
      sessionId: s.id,
      eventSeq: r.seq,
      at: "2026-09-16T12:00:00.000Z",
      cumUsd: 20,
      cliProcess: "/tmp/cc-socks/9.sock",
    });
    // $20 over 0 → 10%: $2 a point.
    await store.recordLimitReading({ accountId: account.id, at: "2026-09-14T22:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0 });
    await store.recordLimitReading({ accountId: account.id, at: "2026-09-21T20:00:00.000Z", window: "seven_day", resetsAt: R2, utilization: 0.1 });
    return { ...b, account, theirs };
  }

  it("opens on the default account, offering every account that has reported", async () => {
    const { deps, store } = await twoAccounts();
    // The default account is named by the store's seed, not by this test.
    const mine = (await store.getAccount("default"))!.name;
    const s = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(s.account).toEqual({ id: "default", name: mine });
    expect(s.accounts.map((a) => a.name)).toEqual([mine, "Acme"]);
    expect(s.products.map((p) => p.name)).not.toContain("Acme Shop");
  });

  it("at a level, offers its pool's accounts then any other with its spend this week, opening on the pick (AFK-2757)", async () => {
    const { deps, store, account, theirs } = await twoAccounts();
    const mine = (await store.getAccount("default"))!;
    const acme = { kind: "client" as const, name: "Acme", clientId: theirs.clientId!, productIds: [theirs.id] };
    // Outside Acme's pool, and nothing of Acme's on it yet: not offered.
    expect((await buildSpendScreen(deps, { now: NOW, scope: acme })).accounts.map((a) => a.id)).toEqual([account.id]);
    await store.recordSpend({ source: "eval", accountId: mine.id, costUsd: 2, at: "2026-09-18T12:00:00.000Z", productId: theirs.id });
    const s = await buildSpendScreen(deps, { now: NOW, scope: acme });
    expect(s.accounts.map((a) => a.id)).toEqual([account.id, mine.id]);
    expect(s.account?.id).toBe(account.id);
    expect((await buildSpendScreen(deps, { now: NOW, scope: acme, accountId: mine.id })).account?.id).toBe(mine.id);
  });

  it("offers an account whose week is mostly another client's, for the scope's one small row (AFK-2757)", async () => {
    const { deps, store, account, theirs } = await twoAccounts();
    const mine = (await store.getAccount("default"))!;
    const other = await store.createProduct("Other's app", { clientId: (await store.createClient("Other")).id });
    for (let i = 0; i < 201; i++) {
      await store.recordSpend({ source: "eval", accountId: mine.id, costUsd: 50, at: "2026-09-18T10:00:00.000Z", productId: other.id });
    }
    await store.recordSpend({ source: "eval", accountId: mine.id, costUsd: 0.01, at: "2026-09-18T11:00:00.000Z", productId: theirs.id });
    const acme = { kind: "client" as const, name: "Acme", clientId: theirs.clientId!, productIds: [theirs.id] };
    expect((await buildSpendScreen(deps, { now: NOW, scope: acme })).accounts.map((a) => a.id)).toEqual([account.id, mine.id]);
    expect((await buildSpendScreen(deps, { now: NOW, scope: acme, accountId: mine.id })).account?.id).toBe(mine.id);
  });

  it("offers an account only the client's own client-wide sessions spent on (AFK-2757)", async () => {
    const { deps, store, account, theirs } = await twoAccounts();
    const mine = (await store.getAccount("default"))!;
    const explore = await store.createSession("client", theirs.clientId!, "Explore");
    const r = await store.appendSessionEvent(explore.id, "sdk", result(3));
    await store.recordTurnSpend({ accountId: mine.id, sessionId: explore.id, eventSeq: r.seq, at: "2026-09-18T12:00:00.000Z", cumUsd: 3, cliProcess: "/tmp/cc-socks/7.sock" });
    const acme = { kind: "client" as const, name: "Acme", clientId: theirs.clientId!, productIds: [theirs.id] };
    expect((await buildSpendScreen(deps, { now: NOW, scope: acme })).accounts.map((a) => a.id)).toEqual([account.id, mine.id]);
    // At a product, the client's own work is not the product's.
    const shop = { kind: "product" as const, name: "Acme Shop", clientId: theirs.clientId!, productIds: [theirs.id] };
    expect((await buildSpendScreen(deps, { now: NOW, scope: shop })).accounts.map((a) => a.id)).toEqual([account.id]);
  });

  it("shows only the named account's rows, on its own rate", async () => {
    const { deps, account } = await twoAccounts();
    const s = await buildSpendScreen(deps, { accountId: account.id, resetsAt: R2, now: NOW });
    expect(s.account?.name).toBe("Acme");
    expect(s.window).toMatchObject({ totalUsd: 20 });
    expect(s.products.map((p) => [p.name, p.usd])).toEqual([["Acme Shop", 20]]);
    expect(s.other).toEqual([]);
  });

  it("shows an unstamped row on the account its product's client runs on, and on no other (AFK-442)", async () => {
    // A row stamped with no account follows its product's client, and an
    // unassigned client's goes to the default.
    const { store, deps, account, theirs, product } = await twoAccounts();
    const unstamped = async (productId: string, usd: number, at: string) =>
      await store.recordSpend({ source: "eval", costUsd: usd, label: "suite", productId, at });
    const before = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    await unstamped(theirs.id, 7, "2026-09-17T12:00:00.000Z");
    await unstamped(theirs.id, 100, "2026-09-10T12:00:00.000Z");
    await unstamped(product.id, 3, "2026-09-16T12:00:00.000Z");

    const theirView = await buildSpendScreen(deps, { accountId: account.id, resetsAt: R2, now: NOW });
    expect(theirView.kinds.other).toMatchObject({ usd: 7 });
    expect(theirView.days.find((d) => d.day === "2026-09-17")!.usd).toBeCloseTo(7);
    expect(theirView.products.find((p) => p.name === "Acme Shop")!.usd).toBeCloseTo(20 + 7);
    expect(theirView.window).toMatchObject({ totalUsd: 27 });

    const myView = await buildSpendScreen(deps, { resetsAt: R2, now: NOW });
    expect(myView.kinds.other.usd - before.kinds.other.usd).toBeCloseTo(3);
    expect(myView.products.map((p) => p.name)).not.toContain("Acme Shop");
  });

  it("offers one account, and so no switcher, until a second has reported", async () => {
    const { deps } = await busyWeek();
    expect((await buildSpendScreen(deps, { resetsAt: R2, now: NOW })).accounts).toHaveLength(1);
  });
});

/* AFK-830: Spend at a client and at a product. */
describe("buildSpendScreen at a scope", () => {
  const scoped = (kind: "client" | "product", clientId: string, productIds: string[]) => ({
    kind,
    name: kind === "client" ? "Personal" : "Widget",
    clientId,
    productIds,
  });

  it("is a product's rows alone, on its account's window", async () => {
    const { store, deps, product } = await busyWeek();
    const gadget = await store.createProduct("Gadget");
    const elsewhere = await store.createSession("product", gadget.id, "Explore");
    const cum = await store.appendSessionEvent(elsewhere.id, "sdk", { type: "result", total_cost_usd: 6 });
    await store.recordTurnSpend({ accountId: "default", sessionId: elsewhere.id, eventSeq: cum.seq, at: "2026-09-17T14:00:00.000Z", cumUsd: 6, cliProcess: "/tmp/cc-socks/2.sock" });

    const s = await buildSpendScreen(deps, {
      resetsAt: R2,
      now: NOW,
      // Named in vain: the scope picks the account.
      accountId: "nobody",
      scope: scoped("product", PERSONAL_CLIENT_ID, [product.id]),
    });
    expect(s.account?.id).toBe("default");
    expect(s.accounts).toHaveLength(1);
    expect(s.scope).toEqual({ kind: "product", name: "Widget" });
    // Gadget's $6 is not Widget's.
    expect(s.window?.totalUsd).toBe(46);
    expect(s.kinds.todos.usd).toBe(30);
    // The client-altitude exploration and Gadget's are not Widget's.
    expect(s.kinds.explorations.usd).toBe(10);
    expect(s.kinds.other.usd).toBe(6);
    expect(s.products.map((p) => p.name)).toEqual(["Widget"]);
    expect(s.explorations).toHaveLength(1);
  });

  it("is a client's products and its own client-wide work, and empty where its account has never reported", async () => {
    const { store, deps, product, clientExplore } = await busyWeek();
    const gadget = await store.createProduct("Gadget");
    // Another client's client-wide exploration, on the same account: not Personal's.
    const other = await store.createClient("Elsewhere");
    const theirExplore = await store.createSession("client", other.id, "Weigh theirs");
    const r = await store.appendSessionEvent(theirExplore.id, "sdk", result(7));
    await store.recordTurnSpend({ accountId: "default", sessionId: theirExplore.id, eventSeq: r.seq, at: "2026-09-17T15:00:00.000Z", cumUsd: 7, cliProcess: "/tmp/cc-socks/3.sock" });
    const s = await buildSpendScreen(deps, {
      resetsAt: R2,
      now: NOW,
      scope: scoped("client", PERSONAL_CLIENT_ID, [product.id, gadget.id]),
    });
    // Widget's $46 and the client-wide exploration's $4 (AFK-914).
    expect(s.window?.totalUsd).toBe(50);
    expect(s.kinds.explorations.usd).toBe(14);
    expect(s.explorations.map((e) => e.href)).toContain(`/explorations?session=${clientExplore.id}`);
    expect(s.explorations.map((e) => e.href)).not.toContain(`/explorations?session=${theirExplore.id}`);
    expect(s.products.map((p) => [p.name, p.usd])).toEqual([["Widget", 46], ["Personal, client-wide", 4]]);
    // At a product, the client's own work is not the product's.
    const widget = await buildSpendScreen(deps, { resetsAt: R2, now: NOW, scope: scoped("product", PERSONAL_CLIENT_ID, [product.id]) });
    expect(widget.window?.totalUsd).toBe(46);
    // At All, the other client's exploration is counted with the rest.
    expect((await buildSpendScreen(deps, { resetsAt: R2, now: NOW })).window?.totalUsd).toBe(57);

    const acme = await store.createClient("Acme");
    const own = await store.createAccount("Acme", "/tokens/acme.token");
    await store.setPool({ kind: "client", id: acme.id }, [{ accountId: own.id }]);
    const theirs = await buildSpendScreen(deps, { now: NOW, scope: scoped("client", acme.id, []) });
    expect(theirs.account).toEqual({ id: own.id, name: "Acme" });
    expect(theirs.window).toBeNull();
    expect(theirs.scope).toEqual({ kind: "client", name: "Personal" });
  });
});

// AFK-6742: a Kiro seat's month, in dollars, with its credits at its price, and the credits
// its reading counted and no session reported named under Other, which counts them.
it("shows a Kiro seat's month of credits, and names its seat rows under Other", async () => {
  const { store, deps, product } = await board();
  const n = Math.random().toString(36).slice(2);
  const seat = await store.createAccount(`Seat ${n}`, `/nowhere/seat-${n}`, { provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 } });
  await store.recordLimitReadings([
    { accountId: seat.id, at: "2026-09-10T12:00:00.000Z", window: "monthly_credits", resetsAt: "2026-10-01T00:00:00.000Z", utilization: 0.1, credits: { used: 100, limit: 1000 } },
  ]);
  const session = await store.createSession("product", product.id, "On Kiro");
  // The session's own turn, $0.40, and two seat rows the reconciliation wrote, $0.60 and $0.20.
  await store.recordSpend({ source: "session", accountId: seat.id, sessionId: session.id, productId: product.id, costUsd: 0.4, at: "2026-09-16T12:00:00.000Z" });
  const label = "counted from Kiro's credits reading";
  await store.recordSpend({ source: "seat", accountId: seat.id, label, costUsd: 0.6, at: "2026-09-17T12:00:00.000Z" });
  await store.recordSpend({ source: "seat", accountId: seat.id, label, costUsd: 0.2, at: "2026-09-18T12:00:00.000Z" });

  const s = await buildSpendScreen(deps, { accountId: seat.id, now: NOW });
  expect(s.period).toBe("month");
  expect(s.paid).toBeNull();
  expect(s.window).toMatchObject({ startsAt: "2026-09-01T00:00:00.000Z", resetsAt: "2026-10-01T00:00:00.000Z", current: true });
  expect(s.window!.totalUsd).toBeCloseTo(1.2, 9);
  expect(s.credits).toEqual({ provider: "kiro", price: 0.04, credits: expect.closeTo(30, 9) });
  const seatRows = s.other.filter((r) => r.source === "seat");
  expect(seatRows).toEqual([{ source: "seat", title: label, model: null, blurb: null, at: null, startedFrom: null, product: null, calls: 2, usd: expect.closeTo(0.8, 9) }]);
  expect(s.kinds.other.usd).toBeCloseTo(0.8, 9);
  expect(s.kinds.other.count).toBe(2);
});

/**
 * Each dep's round when `read` runs with every dep held (AFK-3558, as
 * AFK-3278's Overview test): an answer is handed back only once every dep
 * then in flight has answered, so a dep that waits behind another's answer
 * is read in a later round. A dep read twice keeps its latest round.
 */
async function roundsOf(deps: SpendScreenDeps, read: (deps: SpendScreenDeps) => Promise<unknown>): Promise<Record<string, number>> {
  const rounds: Record<string, number> = {};
  let round = 0;
  let inFlight = 0;
  let held: (() => void)[] = [];
  const wrapped = Object.fromEntries(
    Object.entries(deps).map(([name, dep]) => [
      name,
      typeof dep !== "function"
        ? dep
        : (...args: unknown[]) => {
            const out = (dep as (...a: unknown[]) => unknown)(...args);
            if (!(out instanceof Promise)) return out;
            rounds[name] = round;
            inFlight++;
            return new Promise((resolve, reject) => {
              out.then(
                (v) => (inFlight--, held.push(() => resolve(v))),
                (e) => (inFlight--, held.push(() => reject(e))),
              );
            });
          },
    ]),
  ) as unknown as SpendScreenDeps;
  let done = false;
  const reading = read(wrapped).finally(() => (done = true));
  for (;;) {
    do await new Promise((r) => setImmediate(r));
    while (inFlight > 0);
    if (done) break;
    expect(held.length, "a read that waits on nothing held").toBeGreaterThan(0);
    round++;
    const release = held;
    held = [];
    for (const r of release) r();
  }
  await reading;
  return rounds;
}

/**
 * The deps `read` reads while `hold`'s answer is kept back: every other
 * answers as it comes, and once nothing else is in flight `hold` is
 * answered. A read that needs no answer of `hold`'s but waits behind it is
 * missing.
 */
async function readWhileHeld(deps: SpendScreenDeps, read: (deps: SpendScreenDeps) => Promise<unknown>, hold: string): Promise<Set<string>> {
  const called = new Set<string>();
  let inFlight = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const wrapped = Object.fromEntries(
    Object.entries(deps).map(([name, dep]) => [
      name,
      typeof dep !== "function"
        ? dep
        : (...args: unknown[]) => {
            const out = (dep as (...a: unknown[]) => unknown)(...args);
            if (!(out instanceof Promise)) return out;
            called.add(name);
            if (name === hold) return out.then(async (v) => (await gate, v));
            inFlight++;
            return out.finally(() => inFlight--);
          },
    ]),
  ) as unknown as SpendScreenDeps;
  const reading = read(wrapped);
  do await new Promise((r) => setImmediate(r));
  while (inFlight > 0);
  const before = new Set(called);
  release();
  await reading;
  return before;
}

it("starts each read once what it needs has answered, never behind another, at each scope (AFK-3558)", async () => {
  const { deps, product } = await busyWeek();
  const scopes: [string, SpendScope | null][] = [
    ["All", null],
    ["a client", { kind: "client", name: "Personal", clientId: PERSONAL_CLIENT_ID, productIds: [product.id] }],
    ["a product", { kind: "product", name: "Widget", clientId: PERSONAL_CLIENT_ID, productIds: [product.id] }],
  ];
  // What each read needs the answer of, as `buildSpendScreen` reads a subscription's week.
  const picks = (scope: SpendScope | null) => ["accountsWithReadings", "listAccounts", "firstSpendAtOf", ...(scope ? ["pools", "accountsSpentAt"] : [])];
  const direct = (scope: SpendScope | null): Record<string, string[]> => ({
    firstSpendAtOf: ["listAccounts"],
    firstSpendAt: picks(scope),
    reportedWeeks: picks(scope),
    rateBooksOf: ["reportedWeeks"],
    spendLines: ["firstSpendAt", "reportedWeeks"],
    listSpend: ["firstSpendAt", "reportedWeeks"],
    todosByIds: ["spendLines", "listSpend"],
    sessionsByIds: ["spendLines", "listSpend"],
    epicsByIds: ["spendLines", "listSpend"],
    productsByIds: ["todosByIds", "sessionsByIds", "epicsByIds"],
    listClients: ["todosByIds", "sessionsByIds", "epicsByIds"],
  });
  for (const [at, scope] of scopes) {
    const read = (d: SpendScreenDeps) => buildSpendScreen(d, { resetsAt: R2, now: NOW, scope });
    const needs = direct(scope);
    const behind = (name: string): Set<string> => {
      const out = new Set<string>();
      for (const n of needs[name] ?? []) for (const m of [n, ...behind(n)]) out.add(m);
      return out;
    };
    const rounds = await roundsOf(deps, read);
    // The client-wide exploration is named at All and at its client, never at a product.
    const names = Object.keys(needs).concat(picks(scope)).filter((n) => n !== "listClients" || scope?.kind !== "product");
    expect(Object.keys(rounds).sort(), at).toEqual([...new Set(names)].sort());
    // Each read in the round after the last of what it needs.
    for (const name of Object.keys(rounds)) {
      const after = [...(needs[name] ?? [])].map((n) => rounds[n] + 1);
      expect(rounds[name], `${at}, ${name}`).toBe(Math.max(0, ...after));
    }
    // Held back one at a time, each read holds up only what needs it.
    for (const hold of Object.keys(rounds)) {
      const read2 = await readWhileHeld(deps, read, hold);
      const waits = Object.keys(rounds).filter((n) => n !== hold && behind(n).has(hold));
      expect([...read2].sort(), `${at}, ${hold} held back`).toEqual(Object.keys(rounds).filter((n) => !waits.includes(n)).sort());
    }
  }
});
