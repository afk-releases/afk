import { afterEach, describe, expect, it } from "vitest";
import type { PoolMember } from "./account-pick";
import type { QueueStatus } from "./domain/chrome-status";
import type { Account, AccountResets } from "./domain/clients";
import { readInbox } from "./inbox";
import { itemPhrase, itemPush, windowPush } from "./inbox-push";
import { resetSnippet, resetSubject } from "./inbox/resets";
import { readMeterGuard } from "./meter-guard";
import { readPools } from "./pool-read";
import { resetAsks, type AskPool } from "./reset-asks";
import { keepResetAsks, keptResetAsks, setKeptResetAsks } from "./reset-asks-board";
import type { WeekRow } from "./meter-rule";
import { createAccount, setAccountHolder, setAccountResets } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { recordLimitReadings } from "./store/bound/limit-readings";
import { setPool } from "./store/bound/pools";
import { createProduct } from "./store/bound/products";
import { recordSweepStart } from "./store/bound/sweep-starts";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";

/**
 * When afk asks a subscription's holder to use a Claude reset (AFK-10638,
 * Decided 6 and 7), and when the ask leaves.
 */

const NOW = Date.parse("2026-11-26T10:00:00.000Z");
const HOUR = 3_600_000;
const at = (ms: number) => new Date(NOW + ms).toISOString();
const held = (n: number, until = "2026-12-10"): AccountResets => ({ held: n, until, recordedAt: at(-24 * HOUR), usedAt: null });

function member(id: string, used: number, resetsIn: number, over: Partial<Account> = {}): PoolMember {
  return {
    account: {
      id,
      name: id,
      provider: "subscription",
      tokenPath: `/tokens/${id}`,
      providerSettings: {},
      modelMap: {},
      isDefault: false,
      tokenRefusedAt: null,
      holder: null,
      budgets: { daily: null, weekly: null, monthly: null },
      providerStop: null,
      usageLimit: null,
      credentialUnreadable: null,
      toolsByCommand: false,
      createdAt: at(-30 * 24 * HOUR),
      ...over,
    },
    stopAt: null,
    week: { utilization: used, resetsAt: at(resetsIn) },
    budget: null,
  };
}

// "full" used its week, which resets on its own in 3 days; "busy" rose 20 points in 3 hours to 90%.
const rows = (rise = 0.2): WeekRow[] => [
  { accountId: "full", at: at(-4 * HOUR), resetsAt: at(72 * HOUR), utilization: 1 },
  { accountId: "busy", at: at(-3 * HOUR), resetsAt: at(120 * HOUR), utilization: 0.9 - rise },
  { accountId: "busy", at: at(-60_000), resetsAt: at(120 * HOUR), utilization: 0.9 },
];
const pool = (full: Partial<Account>, more: PoolMember[] = []): AskPool[] => [
  { level: { kind: "client", id: "acme" }, members: [member("full", 1, 72 * HOUR, full), member("busy", 0.9, 120 * HOUR), ...more] },
];

describe("use one now (AFK-10638, Decided 6)", () => {
  it("asks where a used-up subscription holds a reset and the guard counting none would hold, saying whether work waits", () => {
    const [ask] = resetAsks(pool({ resets: held(1) }), rows(), NOW);
    expect(ask).toMatchObject({ accountId: "full", when: "now", percent: 100, held: 1, until: "2026-12-10", weekResetsAt: at(72 * HOUR) });
    // 110 points of room against 480 at the rate: the guard holds even counting it, so work waits.
    expect(ask.holds).toBe(true);
    // Six resets are 610 points, past what the rate spends before "full" is back: work starts on the bet.
    expect(resetAsks(pool({ resets: held(6) }), rows(), NOW)[0]).toMatchObject({ accountId: "full", holds: false });
  });

  it("names the one whose own week resets furthest away, once", () => {
    const sooner = member("sooner", 1, 24 * HOUR, { resets: held(1) });
    const asks = resetAsks(pool({ resets: held(1) }, [sooner]), rows(), NOW);
    expect(asks.map((a) => a.accountId)).toEqual(["full"]);
    // Two pools asking for the same account make one ask.
    expect(resetAsks([...pool({ resets: held(1) }), { ...pool({ resets: held(1) })[0], level: { kind: "all" } }], rows(), NOW)).toHaveLength(1);
  });

  it("asks on a subscription stamped out of usage too", () => {
    const stamped = pool({ resets: held(1), usageLimit: { at: at(-HOUR), until: at(72 * HOUR) } });
    stamped[0].members[0].week = { utilization: 0.6, resetsAt: at(72 * HOUR) };
    expect(resetAsks(stamped, rows(), NOW)[0]).toMatchObject({ accountId: "full", when: "now", percent: 60 });
  });

  it("asks nothing where the subscription has room, or nothing but its credential or its provider holds it", () => {
    const roomy = pool({ resets: held(1) });
    roomy[0].members[0].week = { utilization: 0.5, resetsAt: at(72 * HOUR) };
    expect(resetAsks(roomy, rows(), NOW).filter((a) => a.accountId === "full")).toEqual([]);
    expect(resetAsks(pool({ resets: held(1), tokenRefusedAt: at(-HOUR) }), rows(), NOW)).toEqual([]);
  });

  it("leaves once the reset is read used: none in hand", () => {
    expect(resetAsks(pool({ resets: { ...held(0), usedAt: at(-60_000) } }), rows(), NOW)).toEqual([]);
  });

  it("leaves once the subscription's own week resets", () => {
    const after = NOW + 72 * HOUR + 60_000;
    expect(resetAsks(pool({ resets: held(1) }), rows(), after)).toEqual([]);
  });

  it("leaves once the guard counting no resets no longer holds", () => {
    // "busy" at half its week with no rise over the window: nothing spends, and the room lasts.
    const quiet = pool({ resets: held(1) });
    quiet[0].members[1].week = { utilization: 0.5, resetsAt: at(120 * HOUR) };
    const flat = rows(0).map((r) => (r.accountId === "busy" ? { ...r, utilization: 0.5 } : r));
    expect(resetAsks(quiet, flat, NOW)).toEqual([]);
  });

  it("gives way to use it today on the last day, and leaves once that day ends", () => {
    const today = resetAsks(pool({ resets: held(1, "2026-11-26") }), rows(), NOW);
    expect(today).toEqual([expect.objectContaining({ accountId: "full", when: "today", held: 1, until: "2026-11-26" })]);
    expect(resetAsks(pool({ resets: held(1, "2026-11-26") }), rows(), Date.parse("2026-11-27T00:00:00.000Z"))).toEqual([]);
  });
});

describe("the item's words (AFK-10638)", () => {
  const base = { accountName: "ops@acme", weekResetsAt: "2026-11-29T17:00:00.000Z" };
  it("says use one now, or use it today", () => {
    expect(resetSubject({ ...base, when: "now" }, Date.parse("2026-11-26T10:00:00.000Z"))).toMatch(/^Use a reset on ops@acme now: the week is used up until \w{3} \d+ \w{3} \d\d:\d\d$/);
    expect(resetSubject({ ...base, when: "today" }, NOW)).toBe("Use ops@acme's reset today: the offer ends after today");
  });

  it("counts the work waiting where the guard holds even counting resets, else what a press gives back", () => {
    const waiting = [{ ref: "ACME-1", title: "One", href: "/todos/ACME-1" }];
    expect(resetSnippet({ when: "now", holds: true, waiting, percent: 100 })).toBe("1 new start waiting");
    expect(resetSnippet({ when: "now", holds: true, waiting: [...waiting, { ...waiting[0], ref: "ACME-2" }], percent: 100 })).toBe("2 new starts waiting");
    expect(resetSnippet({ when: "now", holds: false, waiting: [], percent: 98 })).toBe("gives back 98% of a week");
    expect(resetSnippet({ when: "today", holds: false, waiting: [], percent: 41 })).toBe("gives back 41% of a week");
  });
});

describe("the Inbox item on the board (AFK-10638)", () => {
  afterEach(() => setKeptResetAsks(undefined));

  it("reaches the holder alone, or the Admins where nobody holds it, pushes its subject and snippet, and leaves with its ask", async () => {
    const n = Math.random().toString(36).slice(2);
    const full = await createAccount(`Full ${n}`, `/nowhere/full-${n}`, { provider: "subscription" });
    const busy = await createAccount(`Busy ${n}`, `/nowhere/busy-${n}`, { provider: "subscription" });
    const client = await createClient(`Reset client ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: full.id }, { accountId: busy.id }]);
    const product = await createProduct(`Reset inbox ${n}`, { clientId: client.id });
    const todo = await createTodo(product.id, "Waits on the guard", BY_HUMAN);
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    await recordLimitReadings([
      { accountId: full.id, at: iso(-4 * HOUR), window: "seven_day", resetsAt: iso(72 * HOUR), utilization: 1 },
      { accountId: busy.id, at: iso(-3 * HOUR), window: "seven_day", resetsAt: iso(120 * HOUR), utilization: 0.7 },
      { accountId: busy.id, at: iso(-60_000), window: "seven_day", resetsAt: iso(120 * HOUR), utilization: 0.9 },
    ]);
    await setAccountResets(full.id, 1, "2099-12-10");
    // The queue the tick kept: the product's line is the guard's, holding the todo.
    const line = "the guard's line";
    const queue = { products: [{ productId: product.id, meterHold: line }], held: [{ kind: "meter", line, refs: [todo.ref] }] } as unknown as QueueStatus;

    expect(await keepResetAsks(await readPools(now), queue, now)).toBe(true);
    const items = (await readInbox()).items.filter((i) => i.key === `reset:${full.id}`);
    expect(items).toHaveLength(1);
    const item = items[0];
    expect(item).toMatchObject({
      kind: "reset",
      from: { lead: full.name, trail: "model account" },
      subject: expect.stringMatching(new RegExp(`^Use a reset on ${full.name} now: the week is used up until `)),
      snippet: "1 new start waiting",
      reset: { accountId: full.id, when: "now", held: 1, until: "2099-12-10", holder: null, holds: true, waiting: [{ ref: todo.ref, title: "Waits on the guard", href: `/todos/${todo.ref}` }] },
    });
    expect(item.to).toMatchObject({ kind: "admins" });
    expect(itemPhrase(item)).toBe(`${item.subject} (1 new start waiting)`);
    expect(windowPush([item, item]).body).toContain(`${item.subject} (1 new start waiting)`);
    expect(itemPush(item)).toEqual({ title: `${full.name} model account`, body: `${item.subject}: 1 new start waiting` });
    // A second tick keeps it where it arrived, so it pushes once.
    const since = keptResetAsks()[0].since;
    await keepResetAsks(await readPools(now + 60_000), queue, now + 60_000);
    expect(keptResetAsks()[0].since).toBe(since);

    // With no queue to read, as on the first tick after a boot, it still says the guard holds, naming no work.
    setKeptResetAsks(undefined);
    await keepResetAsks(await readPools(now), null, now);
    const bare = (await readInbox()).items.find((i) => i.key === `reset:${full.id}`)!;
    expect(bare.reset).toMatchObject({ holds: true, waiting: [] });
    await keepResetAsks(await readPools(now), queue, now);

    // Held by a person, it reaches them alone.
    const holder = { id: `person-${n}`, name: "Jo" };
    await setAccountHolder(full.id, holder);
    await keepResetAsks(await readPools(now), queue, now);
    expect((await readInbox()).items.find((i) => i.key === `reset:${full.id}`)!.to).toMatchObject({ kind: "holder" });

    // None in hand: it leaves.
    await setAccountResets(full.id, 0, null);
    await keepResetAsks(await readPools(now), queue, now);
    expect((await readInbox()).items.some((i) => i.key === `reset:${full.id}`)).toBe(false);
  });
});

describe("the ask reads a pool as the guard does (AFK-10873)", () => {
  afterEach(() => setKeptResetAsks(undefined));

  it("holds a pool of a capped seat and a subscription holding a reset where the guard holds, at the guard's tail", async () => {
    const n = Math.random().toString(36).slice(2);
    const full = await createAccount(`Full ${n}`, `/nowhere/full-${n}`, { provider: "subscription" });
    const kiro = await createAccount(`Seat ${n}`, `/nowhere/seat-${n}`, { provider: "kiro", providerSettings: { region: "eu-central-1", creditPrice: 0.04 } });
    const client = await createClient(`Seat client ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: full.id }, { accountId: kiro.id }]);
    const product = await createProduct(`Seat reset ${n}`, { clientId: client.id });
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    // The seat's 10,000 credits are $4 a point: it rose 28 points, $112, in the last 3 hours to 90%, so the rate is $37.33 an
    // hour and its busiest 3 hours, the guard's tail, about $112. "full" used its week, back in 72 hours with a reset in hand,
    // so the room is $40 on the seat and $3,000 on the reset, less a $300 reserve: $2,740, against $2,688 at the rate.
    const month = iso(20 * 24 * HOUR);
    await recordLimitReadings([
      { accountId: full.id, at: iso(-4 * HOUR), window: "seven_day", resetsAt: iso(72 * HOUR), utilization: 1 },
      { accountId: kiro.id, at: iso(-3 * HOUR - 60_000), window: "monthly_credits", resetsAt: month, utilization: 0.62, credits: { used: 6_200, limit: 10_000 } },
      { accountId: kiro.id, at: iso(-60_000), window: "monthly_credits", resetsAt: month, utilization: 0.9, credits: { used: 9_000, limit: 10_000 } },
    ]);
    await setAccountResets(full.id, 1, "2099-12-10");

    const pools = await readPools(now);
    const guard = await (await readMeterGuard(now, pools))(product.id);
    await keepResetAsks(pools, null, now);
    const ask = keptResetAsks().find((a) => a.accountId === full.id);
    // The guard holds even counting the reset, and so the ask says: at a tail of $20, as it read one before, $2,720 is room enough.
    expect(guard).not.toBeNull();
    expect(ask).toMatchObject({ when: "now", holds: true });
    expect(ask!.holds).toBe(guard !== null);
  });

  it("counts the starts its rate doesn't show yet against the room, as the guard does (AFK-11620)", async () => {
    const n = Math.random().toString(36).slice(2);
    const full = await createAccount(`Full ${n}`, `/nowhere/full-${n}`, { provider: "subscription" });
    const fresh = await createAccount(`Fresh ${n}`, `/nowhere/fresh-${n}`, { provider: "subscription" });
    const client = await createClient(`Started client ${n}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: full.id }, { accountId: fresh.id }]);
    const product = await createProduct(`Started reset ${n}`, { clientId: client.id });
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    // "full" used its week, back in 72 hours with a reset in hand; "fresh" stands at 20%, flat for 4 hours, so the rate is 0
    // and its 80 points less the reserve and tail last. Over 7 days the pool rose 120 points (both weeks began inside them)
    // over 10 starts, 12 a start, and the 5 started a minute ago spend about 60 the rate doesn't show: the room left holds.
    await recordLimitReadings([
      { accountId: full.id, at: iso(-4 * HOUR), window: "seven_day", resetsAt: iso(72 * HOUR), utilization: 1 },
      { accountId: fresh.id, at: iso(-4 * HOUR), window: "seven_day", resetsAt: iso(150 * HOUR), utilization: 0.2 },
    ]);
    await setAccountResets(full.id, 1, "2099-12-10");
    for (let i = 0; i < 10; i++) {
      await recordSweepStart({
        todoId: `started-${n}-${i}`,
        ref: `STARTED-${i}`,
        productId: product.id,
        sessionId: null,
        at: iso(i < 5 ? -48 * HOUR : -60_000),
        release: null,
        lane: "upkeep",
        item: { key: "upkeep", kind: "upkeep", ref: null, title: "Upkeep", place: null },
        pulledBy: null,
        place: 1,
        productPlace: 1,
        ahead: [],
        passed: [],
        upkeep: { share: 20, item: 0, upkeep: 0 },
        first: true,
        why: null,
      } as Parameters<typeof recordSweepStart>[0]);
    }

    const pools = await readPools(now);
    const guard = await (await readMeterGuard(now, pools))(product.id);
    await keepResetAsks(pools, null, now);
    const ask = keptResetAsks().find((a) => a.accountId === full.id);
    // Counting the reset the guard lets work start, and so the ask says; counting none it would hold, so the ask is raised.
    expect(guard).toBeNull();
    expect(ask).toMatchObject({ when: "now", holds: false });
  });
});
