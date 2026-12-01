import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setScheduler, startClock } from "./clock";
import type { Product } from "./domain/products";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";
import { checkStalls, type StallCheckWorld } from "./stall-check";
import { noteStall, takeStalls } from "./stall-log";

/**
 * The stall check (AFK-2295): a stall past the tell threshold reaches the
 * owner of Q1 once, naming the clock whose own code held the thread
 * (AFK-2338), and another stall by the same holder within the spell tells
 * nobody, whatever else was in flight beside it.
 */

let now = Date.parse("2026-10-23T21:00:00.000Z");
const due: (() => void)[] = [];
let restore: () => void;

beforeEach(() => {
  now = Date.parse("2026-10-23T21:00:00.000Z");
  due.length = 0;
  takeStalls();
  restore = setScheduler({
    now: () => now,
    // Each clock's first tick, `first: "now"`; its interval's start, an hour on, never comes.
    setTimeout: (fn, ms) => (ms === 0 ? due.push(fn) : 0),
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  });
});
afterEach(() => restore());

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A clock whose tick awaits until released, as a sweep awaiting the store does: in flight, holding nothing. */
async function inFlight(name: string): Promise<() => Promise<void>> {
  let release!: () => void;
  startClock({ name, everyMs: 3_600_000, first: "now", tick: () => new Promise<void>((r) => (release = r)) });
  due.shift()!();
  await settle();
  return async () => {
    release();
    await settle();
  };
}

/** A clock whose tick holds the thread for `ms` once it resumes from an await, as a sweep folding what it read does. */
async function holdAfterAwait(name: string, ms: number): Promise<number> {
  startClock({
    name,
    everyMs: 3_600_000,
    first: "now",
    tick: async () => {
      await Promise.resolve();
      now += ms;
    },
  });
  due.shift()!();
  await settle();
  return now;
}

/** A clock whose tick holds the thread for `ms`, as the scratch sweep's rmSync did, run once; returns when it ended. */
async function holdBy(name: string, ms: number): Promise<number> {
  startClock({ name, everyMs: 3_600_000, first: "now", tick: () => void (now += ms) });
  due.shift()!();
  await settle();
  return now;
}

async function board() {
  const store = openStore(TEST_DB);
  const product = { id: "afk-product", slug: "afk", status: "active", rolesOn: ["tech_lead"] } as unknown as Product;
  const told: { productId: string; job: string; message: string }[] = [];
  const world: StallCheckWorld = {
    untoldStallSpells: store.untoldStallSpells,
    claimStallSpells: store.claimStallSpells,
    unclaimStallSpells: store.unclaimStallSpells,
    pruneStallReadings: store.pruneStallReadings,
    afkProduct: async () => product,
    tell: async (productId, job, say) => {
      const words = await say();
      if (!words) return "dropped";
      told.push({ productId, job, message: words.message });
      return "told";
    },
  };
  /** What the flush clock does with a minute's stalls. */
  const flush = async () => {
    const { tallies, long } = takeStalls();
    await store.addStallTallies(tallies);
    for (const l of long) await store.noteStallSpell(l);
  };
  return { store, world, told, flush };
}

const opts = { thresholdMs: 500, tellMs: 5_000, version: "tier-aaaa", started: Date.parse("2026-10-23T20:58:00.000Z") };

describe("checkStalls", () => {
  it("tells the tech lead once, naming the clock whose tick spanned the stall, and nobody for a second stall in the spell", async () => {
    const t = await board();
    const ended = await holdBy("session scratch sweep", 17_400);
    noteStall({ ms: 17_400, endedAt: ended, role: "dev" }, opts);
    await t.flush();

    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 1 });
    expect(t.told).toHaveLength(1);
    expect(t.told[0].job).toBe("tech_lead");
    expect(t.told[0].message).toContain("17.4 s ending 2026-10-23T21:00:17.400Z, held by the tick of session scratch sweep, under tier-aaaa (dev)");

    // The next pass, 55 minutes on, stalls again: the same spell.
    now += 55 * 60_000;
    const again = await holdBy("session scratch sweep", 14_000);
    noteStall({ ms: 14_000, endedAt: again, role: "dev" }, opts);
    await t.flush();
    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 0 });
    expect(t.told).toHaveLength(1);

    // Both stalls are in the tally, warm-up and all.
    const rows = await t.store.stallReadingsBetween("2026-10-23T00:00:00.000Z", "2026-10-24T00:00:00.000Z");
    expect(rows.map((r) => ({ hour: r.hour, role: r.role, stalls: r.stalls, longestMs: r.longestMs, heldMs: r.heldMs }))).toEqual([
      { hour: "2026-10-23T21:00:00.000Z", role: "dev", stalls: 2, longestMs: 17_400, heldMs: 31_400 },
    ]);
  });

  // AFK-2338, done-when 1.
  it("keys a stall by the clock that held the thread alone, never by a tick only in flight beside it", async () => {
    const t = await board();
    const siem = await inFlight("SIEM export");
    const ended = await holdBy("stall trigger", 6_000);
    noteStall({ ms: 6_000, endedAt: ended, role: "dev" }, opts);
    await siem();
    await t.flush();
    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 1 });
    expect(t.told[0].message).toContain("held by the tick of stall trigger, under");
    expect(t.told[0].message).not.toContain("SIEM export");

    // Ten minutes on it holds again, after an await this time, with another tick in flight: the same spell.
    now += 10 * 60_000;
    const park = await inFlight("park sweep");
    const again = await holdAfterAwait("stall trigger", 7_000);
    noteStall({ ms: 7_000, endedAt: again, role: "dev" }, opts);
    await park();
    await t.flush();
    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 0 });
    expect(t.told).toHaveLength(1);
    const spells = await t.store.untoldStallSpells();
    expect(spells).toEqual([]);
  });

  // AFK-2338, done-when 2.
  it("keys a stall held outside any clock as none, though a tick was in flight", async () => {
    const t = await board();
    const siem = await inFlight("SIEM export");
    // A route, GC or a starved machine holds the thread; no clock's code runs.
    now += 8_000;
    noteStall({ ms: 8_000, endedAt: now, role: "dev" }, opts);
    await siem();
    await t.flush();
    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 1 });
    expect(t.told[0].message).toContain("held by no clock's tick, under");
    expect(t.told[0].message).not.toContain("SIEM export");
  });

  it("lays no hold at a clock whose tick has ended, in work the tick started and left running", async () => {
    const t = await board();
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    startClock({
      name: "ready sweep",
      everyMs: 3_600_000,
      first: "now",
      // A session's pump, started inside the tick and never awaited by it.
      tick: () =>
        void (async () => {
          await gate;
          now += 9_000;
        })(),
    });
    due.shift()!();
    await settle();
    // The tick has ended; the loop it left holds the thread while another tick is in flight.
    const siem = await inFlight("SIEM export");
    go();
    await settle();
    noteStall({ ms: 9_000, endedAt: now, role: "dev" }, opts);
    await siem();
    await t.flush();
    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 1 });
    expect(t.told[0].message).toContain("held by no clock's tick, under");
  });

  it("tells again once the holder has been quiet two hours, and for a stall no clock held", async () => {
    const t = await board();
    noteStall({ ms: 6_000, endedAt: await holdBy("lander sweep", 6_000), role: "leader" }, opts);
    await t.flush();
    expect((await checkStalls(t.world, new Date(now))).reached).toBe(1);

    now += 2 * 3_600_000 + 1_000;
    noteStall({ ms: 7_000, endedAt: await holdBy("lander sweep", 7_000), role: "leader" }, opts);
    // Long past any clock's tick: a route or GC held it.
    now += 60_000;
    noteStall({ ms: 5_500, endedAt: now, role: "standby" }, opts);
    await t.flush();
    expect((await checkStalls(t.world, new Date(now))).reached).toBe(2);
    expect(t.told).toHaveLength(2);
    expect(t.told[1].message).toContain("held by the tick of lander sweep");
    expect(t.told[1].message).toContain("held by no clock's tick, under tier-aaaa (standby)");
  });

  // AFK-6912: what collections took of a stall is kept with its hour and its spell, and told.
  it("keeps what collections took of a stall in its hour and its spell, and says it", async () => {
    const t = await board();
    now += 6_200;
    noteStall({ ms: 6_200, endedAt: now, role: "leader", gcMs: 5_100 }, opts);
    noteStall({ ms: 2_000, endedAt: now, role: "leader", gcMs: 40 }, opts);
    await t.flush();
    const [spell] = await t.store.untoldStallSpells();
    expect(spell).toMatchObject({ holder: "none", lastMs: 6_200, lastGcMs: 5_100 });
    const rows = await t.store.stallReadingsBetween("2026-10-23T00:00:00.000Z", "2026-10-24T00:00:00.000Z");
    expect(rows.map((r) => [r.stalls, r.heldMs, r.gcMs])).toEqual([[2, 8_200, 5_140]]);
    expect((await checkStalls(t.world, new Date(now))).reached).toBe(1);
    expect(t.told[0].message).toContain("held by no clock's tick (collections 5.1 s of it), under tier-aaaa (leader)");

    // A release that never read collections leaves its hour and spell unmeasured, never at none.
    now += 3 * 3_600_000;
    noteStall({ ms: 5_500, endedAt: now, role: "standby" }, { ...opts, version: "tier-bbbb" });
    await t.flush();
    const later = await t.store.stallReadingsBetween("2026-10-24T00:00:00.000Z", "2026-10-25T00:00:00.000Z");
    expect(later.map((r) => [r.version, r.gcMs])).toEqual([["tier-bbbb", null]]);
    expect((await t.store.untoldStallSpells()).map((s) => s.lastGcMs)).toEqual([null]);
  });

  it("tallies a stall under the tell threshold and tells nobody of it", async () => {
    const t = await board();
    noteStall({ ms: 1_200, endedAt: now, role: "dev" }, opts);
    noteStall({ ms: 300, endedAt: now, role: "dev" }, opts);
    await t.flush();
    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 0 });
    const rows = await t.store.stallReadingsBetween("2026-10-23T00:00:00.000Z", "2026-10-24T00:00:00.000Z");
    expect(rows.map((r) => [r.stalls, r.longestMs])).toEqual([[1, 1_200]]);
  });

  it("puts the claim back where the words never arrive, so the next check tells", async () => {
    const t = await board();
    noteStall({ ms: 9_000, endedAt: await holdBy("lander sweep", 9_000), role: "dev" }, opts);
    await t.flush();
    const refused: StallCheckWorld = {
      ...t.world,
      tell: async (_p, _j, say, untell) => {
        await say();
        await untell();
        return "refused";
      },
    };
    expect(await checkStalls(refused, new Date(now))).toEqual({ reached: 0 });
    expect(await checkStalls(t.world, new Date(now))).toEqual({ reached: 1 });
  });
});
