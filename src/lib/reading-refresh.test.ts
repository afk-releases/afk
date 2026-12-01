import { describe, expect, it, vi } from "vitest";
import type { Account, AccountProvider } from "./domain/clients";
import type { PoolWorld } from "./pool-read";
import { noteSeatReset } from "./kiro-resets";
import { BEFORE_RESET_EVERY_MS, READING_FRESH_MS, refreshReadings, resetReadingRefreshForTests, staleKiroSeats, staleSubscriptions } from "./reading-refresh";

/* AFK-6742: every Kiro seat's credits are read on the sweep's tick, pooled or not. */
const NOW = Date.parse("2026-11-12T12:00:00.000Z");
const account = (id: string, provider: AccountProvider, over: Partial<Account> = {}): Account => ({
  id,
  name: id,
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
  createdAt: "2026-11-01T00:00:00.000Z",
  ...over,
});

describe("reading Kiro seats", () => {
  it("takes every seat whose key works and whose credits are older than 15 minutes, or never read", () => {
    const fresh = new Date(NOW - 60_000).toISOString();
    const old = new Date(NOW - READING_FRESH_MS - 1).toISOString();
    const seats = [
      account("never", "kiro"),
      account("old", "kiro"),
      account("fresh", "kiro"),
      account("refused", "kiro", { tokenRefusedAt: fresh }),
      account("claude", "subscription"),
    ];
    const reads = new Map([
      ["old", { monthly_credits: old }],
      ["fresh", { monthly_credits: fresh }],
    ]);
    expect(staleKiroSeats(seats, reads, NOW).map((a) => a.id)).toEqual(["never", "old"]);
  });

  it("reads them with no work waiting and no pool holding them, once per throttle", async () => {
    resetReadingRefreshForTests();
    const seat = account(`seat-${Math.random().toString(36).slice(2)}`, "kiro");
    const pools = { accounts: new Map([[seat.id, seat]]) } as unknown as PoolWorld;
    const read: string[] = [];
    const world = { readCredits: async (a: Account) => (read.push(a.id), { refused: false }) };
    expect(await refreshReadings(world, pools, [], NOW)).toEqual([seat.id]);
    expect(await refreshReadings(world, pools, [], NOW + 1000)).toEqual([]);
    expect(read).toEqual([seat.id]);
  });

  it("reads a seat every 2 minutes through the 15 before its month resets (AFK-8169)", async () => {
    const resets = new Map([["seat", new Date(NOW + 15 * 60_000).toISOString()]]);
    const seats = [account("seat", "kiro")];
    const readAgo = (ms: number) => new Map([["seat", { monthly_credits: new Date(NOW - ms).toISOString() }]]);
    // 15 minutes out, a reading 2 minutes old is due; a minute old isn't.
    expect(staleKiroSeats(seats, readAgo(BEFORE_RESET_EVERY_MS + 1), NOW, resets).map((a) => a.id)).toEqual(["seat"]);
    expect(staleKiroSeats(seats, readAgo(60_000), NOW, resets)).toEqual([]);
    // Further out, or past the reset, it waits its 15 minutes.
    expect(staleKiroSeats(seats, readAgo(BEFORE_RESET_EVERY_MS + 1), NOW - 1, resets)).toEqual([]);
    expect(staleKiroSeats(seats, readAgo(-12 * 60_000), NOW + 15 * 60_000, resets)).toEqual([]);

    // The throttle follows it: a read every 2 minutes up to the reset, from the reset its read noted.
    resetReadingRefreshForTests();
    const seat = account(`seat-${Math.random().toString(36).slice(2)}`, "kiro");
    noteSeatReset(seat.id, new Date(NOW + 10 * 60_000).toISOString());
    const pools = { accounts: new Map([[seat.id, seat]]) } as unknown as PoolWorld;
    const world = { readCredits: async () => ({ refused: false }) };
    expect(await refreshReadings(world, pools, [], NOW)).toEqual([seat.id]);
    expect(await refreshReadings(world, pools, [], NOW + 60_000)).toEqual([]);
    expect(await refreshReadings(world, pools, [], NOW + BEFORE_RESET_EVERY_MS)).toEqual([seat.id]);
  });
});

/* AFK-10638: a subscription the Inbox asks its holder to use a reset on is read every 15 minutes, whatever holds it. */
describe("reading a subscription asked for a reset", () => {
  it("takes it with no work waiting, stamped out of usage or at its ceiling, and its credential working", () => {
    const stamped = account("stamped", "subscription", { usageLimit: { at: new Date(NOW - 60_000).toISOString(), until: new Date(NOW + 86_400_000).toISOString() } });
    const refused = account("refused", "subscription", { tokenRefusedAt: new Date(NOW - 60_000).toISOString() });
    const pools = { accounts: new Map([stamped, refused].map((a) => [a.id, a])) } as unknown as PoolWorld;
    const old = new Date(NOW - READING_FRESH_MS - 1).toISOString();
    const fresh = new Date(NOW - 60_000).toISOString();
    expect(staleSubscriptions(pools, [], new Map(), NOW, ["stamped", "refused"]).map((a) => a.id)).toEqual(["stamped"]);
    expect(staleSubscriptions(pools, [], new Map([["stamped", { five_hour: old, seven_day: old }]]), NOW, ["stamped"]).map((a) => a.id)).toEqual(["stamped"]);
    expect(staleSubscriptions(pools, [], new Map([["stamped", { five_hour: fresh, seven_day: fresh }]]), NOW, ["stamped"])).toEqual([]);
    // Not asked for, with no work on its pool, it isn't read.
    expect(staleSubscriptions(pools, [], new Map(), NOW)).toEqual([]);
  });

  it("starts its turn on the tick, once per 15 minutes", async () => {
    resetReadingRefreshForTests();
    const sub = account(`asked-${Math.random().toString(36).slice(2)}`, "subscription");
    const pools = { accounts: new Map([[sub.id, sub]]) } as unknown as PoolWorld;
    const read: string[] = [];
    let ended!: () => void;
    const first = new Promise<void>((r) => (ended = r));
    const world = {
      readUsage: async (a: Account) => {
        read.push(a.id);
        ended();
        return { refused: false, readings: 2 };
      },
    };
    expect(await refreshReadings(world, pools, [], NOW, [sub.id])).toEqual([sub.id]);
    // The first turn has returned, and the throttle has let go of it.
    await first;
    expect(await refreshReadings(world, pools, [], NOW + READING_FRESH_MS - 1, [sub.id])).toEqual([]);
    await vi.waitFor(() => expect(refreshReadings(world, pools, [], NOW + READING_FRESH_MS, [sub.id])).resolves.toEqual([sub.id]));
    expect(read).toEqual([sub.id, sub.id]);
  });
});
