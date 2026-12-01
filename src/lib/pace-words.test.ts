import { describe, expect, it } from "vitest";
import { cellLimit, dollars, landerLimit, movedDates, paceStep, poolLimit, sevenDays, stepped } from "./pace-words";
import type { PaceHorizon, PaceView } from "./pace-view-types";

const NOW = new Date(2026, 9, 16, 9).getTime(); // a Friday, at 09:00 in the run's zone (AFK-8880)
const h = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();

function horizon(perDay: number, rowEnds: Record<string, number>): PaceHorizon {
  return {
    perDay, today: [], week: [], runOutAt: null, todayUsd: 0, weekUsd: 0, starts: {},
    rowEnds: Object.fromEntries(Object.entries(rowEnds).map(([k, hours]) => [k, h(hours)])),
    poolHold: null,
  };
}

describe("the pace popover's figures (AFK-3595)", () => {
  it("says a quiet pace in cents and a busy one in whole dollars", () => {
    expect(dollars(1.66)).toBe("$1.66");
    expect(dollars(17_500)).toBe("$17,500");
  });

  it("steps by the round figure nearest a twenty-fifth of the pace", () => {
    expect(paceStep(2500)).toBe(100);
    expect(paceStep(150)).toBe(5);
    expect(paceStep(1.66)).toBe(0.05);
    expect(paceStep(0)).toBe(0.01);
  });

  it("steps onto the step's own figures, never below $0 (AFK-11299)", () => {
    expect(stepped(2500, 100, false)).toBe(2400);
    expect(stepped(2500, 100, true)).toBe(2600);
    // A pace between steps goes to the next figure each way (AFK-3282's $1.66 is never rounded first).
    expect(stepped(1.66, 0.05, true)).toBe(1.7);
    expect(stepped(1.66, 0.05, false)).toBe(1.65);
    // One step down from one step, or from under it, is $0, the pace that holds every start; nothing goes past it.
    expect(stepped(100, 100, false)).toBe(0);
    expect(stepped(0.01, 0.01, false)).toBe(0);
    expect(stepped(0, 5, false)).toBe(0);
    expect(stepped(0, 5, true)).toBe(5);
  });

  it("splits the last seven days against a week at the pace shown, with the week's figure in words", () => {
    const view = { sevenDays: { todosUsd: 6310, overheadUsd: 5860 } };
    const week = sevenDays(view, 2500);
    expect(week).toMatchObject({ todosUsd: 6310, overheadUsd: 5860, left: 5330, figure: "$12,170 of $17,500 a week" });
    expect(week.shares.todos).toBeCloseTo(6310 / 17_500);
    expect(week.label).toBe("$12,170 of $17,500 a week spent in the last 7 days");
    // Past the week's figure, nothing is left and the gauge is the spend's.
    const over = sevenDays(view, 1000);
    expect(over.left).toBe(0);
    expect(over.shares.todos + over.shares.overhead).toBeCloseTo(1);
    // A quiet product's pace reads in cents (AFK-3282).
    expect(sevenDays({ sevenDays: { todosUsd: 3, overheadUsd: 2 } }, 1.2).figure).toBe("$5.00 of $8.40 a week");
    expect(sevenDays(view, 0).figure).toBe("$12,170 spent");
  });

  it("lists the placed rows whose done-by moves to another day at the tried pace, in order", () => {
    const placed = [
      { key: "m", name: "Milestone: the line works" },
      { key: "j", name: "Journeys" },
      { key: "s", name: "Same day" },
      { key: "g", name: "Gone past the schedule" },
    ];
    const view: Pick<PaceView, "now" | "tried" | "placed"> = {
      placed,
      now: horizon(2500, { m: 24 * 3, j: 24 * 4, s: 2, g: 24 * 5 }),
      tried: horizon(2000, { m: 24 * 4, j: 24 * 7, s: 3 }),
    };
    expect(movedDates(view)).toEqual([
      { key: "m", name: "Milestone: the line works", was: "Mon 19 Oct", is: "Tue 20 Oct" },
      { key: "j", name: "Journeys", was: "Tue 20 Oct", is: "Fri 23 Oct" },
      { key: "g", name: "Gone past the schedule", was: "Wed 21 Oct", is: "Later" },
    ]);
    expect(movedDates({ ...view, tried: null })).toEqual([]);
  });
});

describe("the pace popover's line on the cell (AFK-1445)", () => {
  const cell = { name: "Laurences-MBP", slots: 5, used: 5, fullUsdPerDay: 1180.4 };

  it("says the cell is the limit only where the pace is above what every slot spends", () => {
    expect(cellLimit({ productName: "afk", cell }, 2200)).toBe(
      "At 5 at once on Laurences-MBP, afk can spend about $1,180 a day: a higher pace changes nothing.",
    );
    expect(cellLimit({ productName: "afk", cell }, 1000)).toBeNull();
    expect(cellLimit({ productName: "afk", cell: null }, 2200)).toBeNull();
  });

  it("names the Dos the cell averaged where its schedule runs fewer than its count (AFK-3122)", () => {
    const used = { ...cell, slots: 6, used: 3 };
    expect(cellLimit({ productName: "afk", cell: used }, 2200)).toBe(
      "Over the last 14 days Laurences-MBP has averaged about 3 Dos at once. At that, afk can spend about $1,180 a day: a higher pace changes nothing.",
    );
    expect(cellLimit({ productName: "afk", cell: { ...used, used: 1 } }, 2200)).toContain("about 1 Do at once.");
  });
});

describe("the pace popover's line on the lander (AFK-2472)", () => {
  const cell = { name: "Laurences-MBP", slots: 6, used: 6, fullUsdPerDay: 3600 };
  const lander = { repo: "afk", minutes: 6, usdPerDay: 2200 };
  /** The line the popover shows, as it picks: the lander's, else the cell's. */
  const shown = (view: Pick<PaceView, "productName" | "cell" | "lander">, perDay: number) => landerLimit(view, perDay) ?? cellLimit(view, perDay);

  it("says the lander is the limit where it keeps up with less than the cell and the pace is above it", () => {
    const line = "afk's lander lands one change at a time, about 6 minutes each, so it keeps up with about $2,200 a day: a higher pace only lengthens the queue.";
    expect(shown({ productName: "afk", cell, lander }, 2840)).toBe(line);
    // Above both, still only the lower: the lander's.
    expect(shown({ productName: "afk", cell, lander }, 5000)).toBe(line);
    // With no cell nothing else limits it (AFK-2458's answer).
    expect(landerLimit({ cell: null, lander }, 2840)).toBe(line);
    expect(landerLimit({ cell, lander: { repo: "afk", minutes: 1, usdPerDay: 2200 } }, 2840)).toContain("about 1 minute each");
  });

  it("leaves the cell's line where the cell is the lower", () => {
    const loose = { repo: "afk", minutes: 3, usdPerDay: 9000 };
    expect(landerLimit({ cell, lander: loose }, 5000)).toBeNull();
    expect(shown({ productName: "afk", cell, lander: loose }, 5000)).toBe(
      "At 6 at once on Laurences-MBP, afk can spend about $3,600 a day: a higher pace changes nothing.",
    );
  });

  it("says neither where the pace shown is below both, or with no lander", () => {
    expect(shown({ productName: "afk", cell, lander }, 1500)).toBeNull();
    expect(landerLimit({ cell, lander: null }, 5000)).toBeNull();
  });
});

describe("the pace popover's line on the subscription pool (AFK-3149)", () => {
  const held = { kind: "meter" as const, clause: "Dev Squad's subscriptions are 12 points ahead of their weeks", untilAt: h(6) };
  const cell = { name: "afk-cell", slots: 4, used: 4, fullUsdPerDay: 2400 };
  const lander = { repo: "afk", minutes: 12, usdPerDay: 1800 };
  const shown = (view: Pick<PaceView, "productName" | "cell" | "lander" | "poolRefillPerDay">, horizon: Pick<PaceHorizon, "poolHold"> | null, perDay: number) =>
    poolLimit(view, horizon) ?? landerLimit(view, perDay) ?? cellLimit(view, perDay);

  it("says what the subscriptions refill a day where the pool holds the starts, naming no product or client", () => {
    expect(poolLimit({ poolRefillPerDay: 428.57 }, { poolHold: held })).toBe(
      "Your subscriptions refill about $429 a day for every product on them: a higher pace changes nothing.",
    );
    // A pool with nothing usable holds them too.
    expect(poolLimit({ poolRefillPerDay: 300 }, { poolHold: { kind: "account", clause: "Acme's accounts are all out of room", untilAt: null } })).toContain("$300 a day");
  });

  it("names a pool's Kiro seats, and seats with subscriptions as model accounts (AFK-10678)", () => {
    expect(poolLimit({ poolRefillPerDay: 12.65, poolAccounts: { accounts: 1, seats: 1 } }, { poolHold: held })).toBe(
      "Your Kiro seat refills about $13 a day for every product on it: a higher pace changes nothing.",
    );
    expect(poolLimit({ poolRefillPerDay: 25.3, poolAccounts: { accounts: 2, seats: 2 } }, { poolHold: held })).toBe(
      "Your Kiro seats refill about $25 a day for every product on them: a higher pace changes nothing.",
    );
    expect(poolLimit({ poolRefillPerDay: 441.2, poolAccounts: { accounts: 2, seats: 1 } }, { poolHold: held })).toBe(
      "Your model accounts refill about $441 a day for every product on them: a higher pace changes nothing.",
    );
    // Subscriptions alone keep their words, counted or not.
    expect(poolLimit({ poolRefillPerDay: 428.57, poolAccounts: { accounts: 1, seats: 0 } }, { poolHold: held })).toBe(
      "Your subscriptions refill about $429 a day for every product on them: a higher pace changes nothing.",
    );
  });

  it("says the hold's clause, and no refill or account, where nothing in the pool refills (AFK-10883)", () => {
    const hold = (clause: string) => ({ poolHold: { kind: "account" as const, clause, untilAt: null } });
    expect(poolLimit({ poolRefillPerDay: 0, poolAccounts: { accounts: 0, seats: 0 } }, hold("Kiro seat waits for Ada to sign in again"))).toBe(
      "Kiro seat waits for Ada to sign in again. A higher pace changes nothing.",
    );
    // A clause carrying its own colon or step stays whole, and one ending in a stop gets no second.
    expect(poolLimit({ poolRefillPerDay: 0, poolAccounts: { accounts: 1, seats: 0 } }, hold("Acme Max's provider stopped it: suspended."))).toBe(
      "Acme Max's provider stopped it: suspended. A higher pace changes nothing.",
    );
    expect(poolLimit({ poolRefillPerDay: 0 }, hold("acme's sign-in couldn't be renewed · sign in again in Settings"))).toBe(
      "Acme's sign-in couldn't be renewed · sign in again in Settings. A higher pace changes nothing.",
    );
  });

  it("takes the lander's and the cell's place, so only one limit shows", () => {
    const view = { productName: "afk", cell, lander, poolRefillPerDay: 600 };
    expect(shown(view, { poolHold: held }, 5000)).toMatch(/^Your subscriptions refill about \$600 a day/);
    expect(shown(view, { poolHold: null }, 5000)).toMatch(/^afk's lander/);
  });

  it("says nothing where the pool doesn't hold, or there is no subscription to refill", () => {
    expect(poolLimit({ poolRefillPerDay: 600 }, { poolHold: null })).toBeNull();
    expect(poolLimit({ poolRefillPerDay: 600 }, null)).toBeNull();
    expect(poolLimit({ poolRefillPerDay: null }, { poolHold: held })).toBeNull();
  });
});
