import { describe, expect, it } from "vitest";
import { type RoleJob } from "./domain/jobs";
import { type Product } from "./domain/products";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { checkBoardSize, outgrownOf, type BoardCounts, type BoardSizeWorld } from "./board-size";
import { REAL, SEEDED } from "./real-board";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";

/**
 * The board-size reading (AFK-2105): Q3's production reading, which says when
 * the real board holds more of a count than `REAL`, on Overview's *Worth a
 * look*, and tells the tech lead once per count and `REAL`'s value.
 */

const store = openStore(TEST_DB);

/** A world over the store's flags, with the board's counts and the tell scripted. */
function world(counts: BoardCounts, rolesOn: RoleJob[] = ["tech_lead", "ops_manager"]) {
  const told: { role: RoleJob; outgrown: string[] }[] = [];
  const t: { counts: BoardCounts; told: typeof told; away: boolean; startFails: boolean; w: BoardSizeWorld } = {
    counts,
    told,
    away: false,
    startFails: false,
    w: {
      counts: async () => t.counts,
      openBoardFlags: store.openBoardFlags,
      noteBoardFlag: store.noteBoardFlag,
      clearBoardFlags: store.clearBoardFlags,
      claimBoardFlags: store.claimBoardFlags,
      unclaimBoardFlags: store.unclaimBoardFlags,
      pruneBoardFlags: async () => {},
      afkProduct: async () => ({ id: "afk-product", rolesOn }) as unknown as Product,
      tell: async (_productId, role, say, untell) => {
        // A tell refused (the role paused, say) reaches nobody, and the next reading tells again.
        if (t.away) return "refused";
        const said = await say();
        if (!said) return "dropped";
        if (t.startFails) {
          await untell();
          return "woke";
        }
        const { outgrown } = said.event.payload as { outgrown: { count: string; real: number; held: number }[] };
        told.push({ role, outgrown: outgrown.map((o) => `${o.count} ${o.held}>${o.real}`) });
        return "told";
      },
    },
  };
  return t;
}

/** Counts unique to a test, so the shared store's flags are its own. */
const realOf = (name: string) => ({ [`${name}A`]: 10, [`${name}B`]: 20 });

describe("the board-size reading", () => {
  it("finds each count the board holds more of than REAL, and nothing at REAL", () => {
    const at = Object.fromEntries(Object.entries(REAL)) as BoardCounts;
    expect(outgrownOf(at)).toEqual([]);
    expect(outgrownOf({ ...at, mentions: REAL.mentions + 6, cards: REAL.cards - 1 })).toEqual([{ count: "mentions", real: REAL.mentions, held: REAL.mentions + 6 }]);
  });

  it("finds nothing on a tier seeded at SEEDED once a proof files ten todos into one epic, all needing one todo, and puts up five cards (AFK-2159)", () => {
    const proof: BoardCounts = { openTodos: 10, productOpenTodos: 10, epicMembers: 10, neededBy: 10, mentions: 10, roadmapRows: 10, cards: 5, inboxItems: 5, sessions: 5, liveExplorations: 5 };
    const after = Object.fromEntries(Object.entries(SEEDED).map(([k, n]) => [k, n + (proof[k as keyof BoardCounts] ?? 0)])) as BoardCounts;
    expect(outgrownOf(after)).toEqual([]);
    for (const [k, n] of Object.entries(SEEDED)) expect(n, k).toBeLessThan(REAL[k as keyof typeof REAL]);
  });

  it("raises a count once outgrown, tells the tech lead once per count and value, and clears it when the board no longer holds more", async () => {
    const now = new Date("2026-10-23T12:00:00.000Z");
    const real = realOf("once");
    const t = world({ onceA: 5, onceB: 5 } as BoardCounts);
    const mine = async () => (await store.openBoardFlags()).filter((f) => f.count.startsWith("once"));

    expect(await checkBoardSize(t.w, now, real)).toEqual({ outgrown: 0, told: 0 });
    expect(await mine()).toEqual([]);

    t.counts = { onceA: 12, onceB: 5 } as BoardCounts;
    expect(await checkBoardSize(t.w, now, real)).toEqual({ outgrown: 1, told: 1 });
    expect(t.told).toEqual([{ role: "tech_lead", outgrown: ["onceA 12>10"] }]);
    expect(await mine()).toEqual([expect.objectContaining({ count: "onceA", real: 10, held: 12, wokenRole: "tech_lead" })]);

    // Seen again, held more: the row says so, and nobody is told again.
    t.counts = { onceA: 14, onceB: 25 } as BoardCounts;
    expect(await checkBoardSize(t.w, now, real)).toEqual({ outgrown: 2, told: 1 });
    expect(t.told.at(-1)).toEqual({ role: "tech_lead", outgrown: ["onceB 25>20"] });
    expect((await mine()).map((f) => [f.count, f.held])).toEqual([["onceA", 14], ["onceB", 25]]);

    // Back within REAL: cleared. Outgrown again at the same value within its week's hold: the row again, but told once already.
    t.counts = { onceA: 9, onceB: 9 } as BoardCounts;
    expect(await checkBoardSize(t.w, now, real)).toEqual({ outgrown: 0, told: 0 });
    expect(await mine()).toEqual([]);
    t.counts = { onceA: 11, onceB: 9 } as BoardCounts;
    expect(await checkBoardSize(t.w, now, real)).toEqual({ outgrown: 1, told: 0 });
    expect(t.told).toHaveLength(2);

    // REAL raised and outgrown again: a new finding, told anew.
    t.counts = { onceA: 31, onceB: 9 } as BoardCounts;
    expect(await checkBoardSize(t.w, now, { ...real, onceA: 30 })).toEqual({ outgrown: 1, told: 1 });
    expect((await mine()).map((f) => [f.count, f.real])).toEqual([["onceA", 30]]);
  });

  it("keeps a count's spell and stamp when it comes back within a week of its clear, and tells it again past the week (AFK-2562)", async () => {
    const day = (d: number) => new Date(Date.parse("2026-10-23T12:00:00.000Z") + d * 24 * 3_600_000);
    const real = realOf("hold");
    const t = world({ holdA: 11 } as BoardCounts);
    const mine = async () => (await store.openBoardFlags()).filter((f) => f.count.startsWith("hold"));
    expect(await checkBoardSize(t.w, day(0), real)).toEqual({ outgrown: 1, told: 1 });
    const since = (await mine())[0].since;

    // Cleared on day 1, back on day 7: within the hold, the same finding.
    t.counts = { holdA: 9 } as BoardCounts;
    await checkBoardSize(t.w, day(1), real);
    t.counts = { holdA: 12 } as BoardCounts;
    expect(await checkBoardSize(t.w, day(7), real)).toEqual({ outgrown: 1, told: 0 });
    expect(await mine()).toEqual([expect.objectContaining({ since, wokenRole: "tech_lead" })]);

    // Cleared on day 8, back on day 16: past the hold, new and told again.
    t.counts = { holdA: 9 } as BoardCounts;
    await checkBoardSize(t.w, day(8), real);
    t.counts = { holdA: 13 } as BoardCounts;
    expect(await checkBoardSize(t.w, day(16), real)).toEqual({ outgrown: 1, told: 1 });
    expect(await mine()).toEqual([expect.objectContaining({ since: day(16).toISOString(), held: 13, wokenRole: "tech_lead" })]);
    expect(t.told).toHaveLength(2);
  });

  it("puts a count's claim back where the words never arrive, so the next reading tells it", async () => {
    const now = new Date("2026-10-23T12:00:00.000Z");
    const t = world({ backA: 11 } as BoardCounts);
    t.startFails = true;
    expect(await checkBoardSize(t.w, now, realOf("back"))).toEqual({ outgrown: 1, told: 0 });
    expect((await store.openBoardFlags()).filter((f) => f.count === "backA")).toEqual([expect.objectContaining({ wokenAt: null })]);
    t.startFails = false;
    expect(await checkBoardSize(t.w, now, realOf("back"))).toEqual({ outgrown: 1, told: 1 });
  });

  it("tells the ops manager while the tech lead is off, and tells again while the words reach nobody", async () => {
    const now = new Date("2026-10-23T12:00:00.000Z");
    const t = world({ awayA: 11 } as BoardCounts, ["ops_manager"]);
    t.away = true;
    expect(await checkBoardSize(t.w, now, realOf("away"))).toEqual({ outgrown: 1, told: 0 });
    t.away = false;
    expect(await checkBoardSize(t.w, now, realOf("away"))).toEqual({ outgrown: 1, told: 1 });
    expect(t.told).toEqual([{ role: "ops_manager", outgrown: ["awayA 11>10"] }]);
  });

  it("reads the board's counts from the store in one statement", async () => {
    const before = await store.boardCounts();
    const client = await store.createClient("Board size client");
    const product = await store.createProduct("Board size", { clientId: client.id });
    const named = await store.createTodo(product.id, "Named", BY_HUMAN);
    for (let i = 0; i < 3; i++) await store.createTodo(product.id, `Naming ${i}`, BY_HUMAN, `After ${named.ref}.`);
    const card = await store.createTodo(product.id, "A card", BY_HUMAN);
    await store.setTodoOnActivity(BY_PLATFORM, card.id, true);
    const after = await store.boardCounts();
    expect(after.products - before.products).toBe(1);
    expect(after.clients - before.clients).toBe(1);
    expect(after.cards - before.cards).toBe(1);
    expect(after.openTodos - before.openTodos).toBe(5);
    expect(after.mentions).toBeGreaterThanOrEqual(3);
  });

  // AFK-3805: every count but range commits is read, these three as Spend, a role's tab and a session's details pane list them.
  it("reads one account's todos spent on this week, one role's sessions on one product and one session's touches, each raising a row", async () => {
    const before = await store.boardCounts();
    const product = await store.createProduct("Board size, read");
    const account = await store.createAccount("Board size's account", "/nowhere/board-size.token", { provider: "subscription" });
    const lead = async () => (await store.createSession("product", product.id, "Tech lead", "tech_lead")).id;
    for (let i = 0; i <= before.roleSessions; i++) await lead();
    const toucher = await lead();
    for (let i = 0; i <= before.sessionTouches; i++) await store.createDoc({ productId: product.id }, `Touched ${i}`, "A note.", "", toucher);
    const todos = [];
    for (let i = 0; i <= before.spentTodos; i++) todos.push(await store.createTodo(product.id, `Spent on ${i}`, BY_HUMAN));
    const at = new Date().toISOString();
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3_600_000).toISOString();
    await store.importSpend([
      ...todos.map((t) => ({ source: "session" as const, costUsd: 1, at, accountId: account.id, productId: product.id, todoId: t.id })),
      // Eight days ago: out of the window Spend lists, so no todo of its own.
      { source: "session" as const, costUsd: 1, at: eightDaysAgo, accountId: account.id, productId: product.id, todoId: (await store.createTodo(product.id, "Spent on last week", BY_HUMAN)).id },
    ]);
    const after = await store.boardCounts();
    expect(after.roleSessions).toBe(before.roleSessions + 2);
    expect(after.sessionTouches).toBe(before.sessionTouches + 1);
    expect(after.spentTodos).toBe(before.spentTodos + 1);

    const real = { spentTodos: before.spentTodos, roleSessions: before.roleSessions, sessionTouches: before.sessionTouches };
    const t = world(after);
    t.w.counts = store.boardCounts;
    expect(await checkBoardSize(t.w, new Date(), real)).toEqual({ outgrown: 3, told: 3 });
    expect((await store.openBoardFlags()).filter((f) => f.count in real).map((f) => [f.count, f.real, f.held])).toEqual(
      expect.arrayContaining([
        ["spentTodos", before.spentTodos, before.spentTodos + 1],
        ["roleSessions", before.roleSessions, before.roleSessions + 2],
        ["sessionTouches", before.sessionTouches, before.sessionTouches + 1],
      ]),
    );
  });
});
