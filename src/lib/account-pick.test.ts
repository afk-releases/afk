import { describe, expect, it } from "vitest";
import { fiveHourNow, pickFrom, poolHeldLine, weekNow, type PoolMember } from "./account-pick";
import type { AccountBudgetStatus } from "./domain/chrome-status";
import type { Account, AccountProvider } from "./domain/clients";

/**
 * The pick (AFK-2754, its plan's six steps): which account of a pool one
 * spawn runs on, and when a wholly held pool comes back.
 */
const NOW = Date.parse("2026-10-26T12:00:00Z");
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();

function account(id: string, provider: AccountProvider = "subscription", over: Partial<Account> = {}): Account {
  return {
    id,
    name: id.toUpperCase(),
    provider,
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
    createdAt: at(-100),
    ...over,
  };
}

function sub(id: string, week: number | null, resetsIn: number, over: Omit<Partial<PoolMember>, "account"> & { account?: Partial<Account> } = {}): PoolMember {
  const { account: a, ...rest } = over;
  return {
    account: account(id, "subscription", a),
    stopAt: null,
    week: week === null ? null : { utilization: week, resetsAt: at(resetsIn) },
    budget: null,
    ...rest,
  };
}

function budget(id: string, spentToday: number, reached = false): AccountBudgetStatus {
  return {
    accountId: id,
    accountName: id.toUpperCase(),
    provider: "anthropic",
    isDefault: false,
    periods: [{ period: "daily", budgetUsd: 40, spentUsd: spentToday, guessedUsd: 0, startsAt: at(-12), resetsAt: at(12), resets: "at 00:00", label: "Today", reached }],
    nearest: null,
    stopLine: reached ? `${id.toUpperCase()}'s daily budget is spent · resets at 00:00` : null,
  };
}

function paid(id: string, spentToday: number, reached = false): PoolMember {
  return { account: account(id, "anthropic"), stopAt: null, week: null, budget: budget(id, spentToday, reached) };
}

describe("the pick (AFK-2754)", () => {
  it("takes the subscription whose week resets soonest", () => {
    const pick = pickFrom([sub("late", 0.1, 72), sub("soon", 0.6, 5), sub("mid", 0.2, 30)], { now: NOW });
    expect(pick.account?.id).toBe("soon");
  });

  it("breaks a tie of resets on the lower week, then the name", () => {
    expect(pickFrom([sub("b", 0.5, 5), sub("a", 0.3, 5)], { now: NOW }).account?.id).toBe("a");
    expect(pickFrom([sub("b", 0.3, 5), sub("a", 0.3, 5)], { now: NOW }).account?.id).toBe("a");
  });

  it("drops a held account: credential, provider stop, usage stamp, a full week, the holder and the model", () => {
    const held = [
      sub("cred", 0.1, 1, { account: { credentialUnreadable: { at: at(-1), why: "missing" } } }),
      sub("refused", 0.1, 1, { account: { tokenRefusedAt: at(-1) } }),
      sub("stopped", 0.1, 1, { account: { providerStop: { at: at(-1), reason: "spend limit" } } }),
      sub("stamped", 0.1, 1, { account: { usageLimit: { at: at(-1), until: at(3) } } }),
      sub("full", 1, 2),
      sub("theirs", 0.1, 1),
      sub("unmapped", 0.1, 1),
    ];
    const pick = pickFrom([...held, sub("left", 0.5, 100)], {
      now: NOW,
      holder: (a) => (a.id === "theirs" ? "needs an account its owner may use: THEIRS is someone else's" : null),
      model: (a) => (a.id === "unmapped" ? "UNMAPPED doesn't map opus" : null),
    });
    expect(pick.account?.id).toBe("left");
    expect(Object.fromEntries(pick.passed.map((p) => [p.accountId, p.kind]))).toEqual({
      cred: "credential",
      refused: "credential",
      stopped: "provider",
      stamped: "usage",
      full: "week",
      theirs: "holder",
      unmapped: "model",
    });
  });

  // AFK-11829: Anthropic's workspace limit names when access comes back, and the stop holds only until then.
  it("passes over a money stop until the time its words name, as the pool's backAt, then takes it again", () => {
    const named = { at: at(-12), reason: `You have reached your specified workspace API usage limits. You will regain access on ${at(6).slice(0, 10)} at ${at(6).slice(11, 16)} UTC.` };
    const stopped = { account: account("api", "anthropic", { providerStop: named }), stopAt: null, week: null, budget: null };
    const held = pickFrom([stopped], { now: NOW });
    expect(held.account).toBeNull();
    expect(held.passed).toEqual([expect.objectContaining({ accountId: "api", kind: "provider", until: at(6), why: expect.stringMatching(/^API's provider stopped it until .+: You have reached/) })]);
    expect(held.account === null && held.backAt).toBe(at(6));
    expect(pickFrom([stopped], { now: NOW + 6 * 3_600_000 }).account?.id).toBe("api");
  });

  it("holds a money stop whose words name no time with no until, as before", () => {
    const credits = { account: account("api", "anthropic", { providerStop: { at: at(-12), reason: "Your credit balance is too low to access the Anthropic API." } }), stopAt: null, week: null, budget: null };
    const held = pickFrom([credits], { now: NOW + 1_000 * 3_600_000 });
    expect(held.passed).toEqual([expect.objectContaining({ kind: "provider", until: null, why: "API's provider stopped it: Your credit balance is too low to access the Anthropic API." })]);
    expect(held.account === null && held.backAt).toBeNull();
  });

  it("passes over an account a full five-hour window stamped until that window resets, then takes it again", () => {
    const soon = sub("soon", 0.2, 5, { account: { usageLimit: { at: at(-1), until: at(2) } } });
    const pool = [soon, sub("later", 0.2, 50)];
    expect(pickFrom(pool, { now: NOW }).account?.id).toBe("later");
    expect(pickFrom(pool, { now: NOW + 3 * 3_600_000 }).account?.id).toBe("soon");
  });

  it("holds a ceiling right up to the week's reset, never lifting early", () => {
    const capped = sub("capped", 0.9, 4, { stopAt: 90 });
    const pool = [capped, sub("other", 0.1, 100)];
    expect(pickFrom(pool, { now: NOW }).account?.id).toBe("other");
    expect(pickFrom(pool, { now: NOW + 3.9 * 3_600_000 }).account?.id).toBe("other");
    expect(pickFrom(pool, { now: NOW }).passed).toEqual([expect.objectContaining({ accountId: "capped", kind: "ceiling", until: at(4) })]);
    // Under its ceiling by the raw reading, it has room: 89.6% beside 90.
    expect(pickFrom([sub("under", 0.896, 4, { stopAt: 90 }), sub("other", 0.1, 100)], { now: NOW }).account?.id).toBe("under");
  });

  it("reads a week that has since reset as 0% of the week rolled on from it", () => {
    expect(weekNow({ utilization: 1, resetsAt: at(-1) }, NOW)).toEqual({ utilization: 0, resetsAt: at(-1 + 168) });
    expect(pickFrom([sub("rolled", 1, -1), sub("other", 0.2, 200)], { now: NOW }).account?.id).toBe("rolled");
  });

  it("puts a subscription never read after every one with a known reset", () => {
    expect(pickFrom([sub("unread", null, 0), sub("read", 0.8, 150)], { now: NOW }).account?.id).toBe("read");
    expect(pickFrom([sub("unread", null, 0), sub("read", 1, 150)], { now: NOW }).account?.id).toBe("unread");
  });

  it("uses a paid account only while no subscription has room, least spent today first", () => {
    const pool = [paid("busy", 30), paid("quiet", 2), sub("sub", 0.5, 20)];
    expect(pickFrom(pool, { now: NOW }).account?.id).toBe("sub");
    const spent = [paid("busy", 30), paid("quiet", 2), sub("sub", 1, 20)];
    expect(pickFrom(spent, { now: NOW }).account?.id).toBe("quiet");
    expect(pickFrom([paid("busy", 30), paid("quiet", 41, true), sub("sub", 1, 20)], { now: NOW }).account?.id).toBe("busy");
  });

  it("keeps a warm session on the account it last ran on while that has room", () => {
    const pool = [sub("soon", 0.1, 5), sub("last", 0.3, 50)];
    expect(pickFrom(pool, { now: NOW, keep: "last" }).account?.id).toBe("last");
    // Without room, it goes to the pool's next.
    const full = [sub("soon", 0.1, 5), sub("last", 1, 50)];
    expect(pickFrom(full, { now: NOW, keep: "last" }).account?.id).toBe("soon");
    // Gone from the pool, likewise.
    expect(pickFrom(pool, { now: NOW, keep: "elsewhere" }).account?.id).toBe("soon");
  });

  it("returns no account for a wholly held pool, with the earliest time one comes back", () => {
    const pool = [
      sub("week", 1, 30),
      sub("stamp", 0.2, 50, { account: { usageLimit: { at: at(-1), until: at(3) } } }),
      paid("money", 41, true),
      sub("cred", 0.1, 1, { account: { tokenRefusedAt: at(-1) } }),
    ];
    const pick = pickFrom(pool, { now: NOW });
    expect(pick.account).toBeNull();
    expect(pick.account === null && pick.backAt).toBe(at(3));
  });

  it("says a wholly held pool's line: one account's own, or the level's with who comes back first", () => {
    const clock = (iso: string) => iso.slice(11, 16);
    const one = pickFrom([sub("solo", 1, 3)], { now: NOW });
    expect(one.account === null && poolHeldLine("Acme", one, clock)).toBe("this account's weekly limit is reached");
    const two = pickFrom([sub("lh1", 1, 5), sub("lh2", 0.95, 9, { stopAt: 90 })], { now: NOW });
    expect(two.account === null && poolHeldLine("Acme", two, clock)).toBe("Acme's accounts are all out of room · LH1 back at 17:00");
    // One possessive helper, so All clients reads as English (AFK-12491).
    expect(two.account === null && poolHeldLine("All clients", two, clock)).toBe("All clients' accounts are all out of room · LH1 back at 17:00");
  });
});

/*
 * AFK-6738: a Kiro account runs kiro-cli, never Claude Code. Until AFK-6741
 * builds that engine no session's spawn picks one, and research and afk's
 * own one-shot model calls never do, whatever room it has.
 */
describe("a Kiro account in the pick (AFK-6738, AFK-6741)", () => {
  const kiro = (id: string): PoolMember => ({ account: account(id, "kiro"), stopAt: null, week: null, budget: null });

  it("serves a session's spawn, which runs on kiro-cli (AFK-6741)", () => {
    const pick = pickFrom([kiro("k")], { now: NOW });
    expect(pick.account?.id).toBe("k");
    expect(pick.passed).toEqual([]);
  });

  it("is kept for research when it's the warm account, as for a spawn (AFK-7049)", () => {
    const pick = pickFrom([kiro("k"), paid("p", 1)], { now: NOW, keep: "k" });
    expect(pick.account?.id).toBe("k");
    expect(pick.passed).toEqual([]);
  });

  it("serves afk's own one-turn calls, which ask nothing of its engine (AFK-7009)", () => {
    expect(pickFrom([kiro("k"), paid("p", 1)], { now: NOW }).account?.id).toBe("k");
  });
});

/**
 * AFK-6742: a Kiro seat is windowed on its month of credits, as a
 * subscription is on its week: soonest reset first, held at 100%, and a
 * reset already past rolls on a month, not a week.
 */
describe("a Kiro seat's month of credits in the pick (AFK-6742)", () => {
  const seat = (id: string, used: number, resetsAt: string): PoolMember => ({
    account: account(id, "kiro"),
    stopAt: null,
    week: { utilization: used, resetsAt, monthly: true },
    budget: null,
  });

  it("orders seats and subscriptions together, soonest reset first", () => {
    const pick = pickFrom([sub("s", 0.2, 72), seat("k", 0.9, at(24)), seat("j", 0.1, at(500))], { now: NOW });
    expect(pick.account?.id).toBe("k");
  });

  it("holds a seat whose credits are used up until its month resets, in its own words", () => {
    const pick = pickFrom([seat("k", 1, "2026-11-01T00:00:00.000Z")], { now: NOW });
    expect(pick.account).toBeNull();
    expect(pick.passed[0]).toMatchObject({ kind: "week", until: "2026-11-01T00:00:00.000Z" });
    expect(pick.passed[0].why).toMatch(/^K's credits are used up until /);
  });

  it("holds a seat a failed turn stamped, in its own words", () => {
    const k: PoolMember = { ...seat("k", 0.5, "2026-11-01T00:00:00.000Z"), account: account("k", "kiro", { usageLimit: { at: at(-1), until: "2026-11-01T00:00:00.000Z" } }) };
    const pick = pickFrom([k], { now: NOW });
    expect(pick.passed[0]).toMatchObject({ kind: "usage" });
    expect(pick.passed[0].why).toMatch(/^K's credits are used up until /);
  });

  it("holds a seat whose organization locks afk's briefing in the line it was stamped with, until the hour is out (AFK-7095)", () => {
    const line = "K's Kiro organization locks steering in Kiro's cloud config, so afk can't give this session its briefing, and stopped it.";
    const k: PoolMember = { ...seat("k", 0.1, "2026-11-01T00:00:00.000Z"), account: account("k", "kiro", { usageLimit: { at: at(-1), until: at(1), reason: line } }) };
    const pick = pickFrom([k], { now: NOW });
    expect(pick.account).toBeNull();
    expect(pick.passed[0]).toMatchObject({ kind: "usage", why: line, until: at(1) });
    expect(pickFrom([k], { now: Date.parse(at(2)) }).account?.id).toBe("k");
  });

  it("reads a month already reset as 0% of the month rolled on from it, a calendar month at a time", () => {
    expect(weekNow({ utilization: 1, resetsAt: "2026-09-01T00:00:00.000Z", monthly: true }, NOW)).toEqual({ utilization: 0, resetsAt: "2026-11-01T00:00:00.000Z" });
    // A week's stride is still a week.
    expect(weekNow({ utilization: 1, resetsAt: "2026-10-20T00:00:00.000Z" }, NOW)?.resetsAt).toBe("2026-10-27T00:00:00.000Z");
    expect(pickFrom([seat("k", 1, "2026-10-01T00:00:00.000Z")], { now: NOW }).account?.id).toBe("k");
  });
});

describe("a member's five-hour window (AFK-12487)", () => {
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const H = 3_600_000;

  it("is the newest reading where it was read inside the five hours it names, and they are still running", () => {
    expect(fiveHourNow({ utilization: 0.4, resetsAt: iso(2 * H), at: iso(-H) }, now)).toEqual({ utilization: 0.4, resetsAt: iso(2 * H) });
  });

  it("is none for an account with no five-hour reading", () => {
    expect(fiveHourNow(null, now)).toBeNull();
    expect(fiveHourNow(undefined, now)).toBeNull();
  });

  it("is none where the newest reading is older than its five hours, or was read outside them", () => {
    // Its five hours reset an hour ago, with nothing read since.
    expect(fiveHourNow({ utilization: 0.9, resetsAt: iso(-H), at: iso(-3 * H) }, now)).toBeNull();
    // A reading stamped before the window it names began.
    expect(fiveHourNow({ utilization: 0.1, resetsAt: iso(H), at: iso(-5 * H) }, now)).toBeNull();
  });
});

describe("the pick with room kept (AFK-12490)", () => {
  // A at 90% of a week priced $10 a point ($100 to a 100% top), B at 50%.
  const members = () => [sub("a", 0.9, 1), sub("b", 0.5, 2), paid("p", 0)];
  const room = (need: number | null, reserved: Record<string, number>, waits = true) => ({
    need,
    reserved: (id: string) => reserved[id] ?? 0,
    priceOf: () => 10,
    waits,
  });

  it("gives the first subscription whose room covers the work after what its sessions reserve", () => {
    expect(pickFrom(members(), { now: NOW, room: room(30, { a: 80 }) }).account?.id).toBe("b");
    expect(pickFrom(members(), { now: NOW, room: room(30, { a: 60 }) }).account?.id).toBe("a");
  });

  it("waits where none fits and the work waits, and otherwise takes the first with room", () => {
    const held = pickFrom(members(), { now: NOW, room: room(30, { a: 90, b: 480 }) });
    expect(held).toMatchObject({ account: null, roomKept: true });
    expect(pickFrom(members(), { now: NOW, room: room(30, { a: 90, b: 480 }, false) }).account?.id).toBe("a");
  });

  it("reads five hours at 0.99 as full", () => {
    const full = [sub("a", 0.1, 1, { fiveHour: { utilization: 0.99, resetsAt: at(2) } }), sub("b", 0.5, 2)];
    expect(pickFrom(full, { now: NOW, room: room(1, {}) }).account?.id).toBe("b");
  });

  it("keeps a warm session's account, and reads as without room with no estimate", () => {
    expect(pickFrom(members(), { now: NOW, keep: "a", room: room(30, { a: 90 }) }).account?.id).toBe("a");
    expect(pickFrom(members(), { now: NOW, room: room(null, { a: 90 }) }).account?.id).toBe("a");
  });
});
