import { describe, expect, it } from "vitest";
import { burnPerHour, cadenceIntervals, expectedUsd, INCIDENT_RESERVE, laneSpendOf, laneStartsOf, overheadRate, pacedSevenDays, paceHold } from "./pace";
import { FIRST_GUESS } from "./projection";

import type { PaceSpend } from "./store/measures";

const gate = { perDay: 120, sevenDaysUsd: 0, incidentWeekUsd: 0, incident: false };

describe("the pace (AFK-1187)", () => {
  it("holds nothing where no pace was chosen", () => {
    expect(paceHold({ ...gate, perDay: null, sevenDaysUsd: 100_000 })).toBeNull();
  });

  it("starts nothing new once the last seven days' spend reaches a week at the pace (AFK-3595)", () => {
    // A day well past the pace holds nothing while the week has room: $840 is seven days at $120.
    expect(paceHold({ ...gate, sevenDaysUsd: 500 })).toBeNull();
    expect(paceHold({ ...gate, sevenDaysUsd: 839 })).toBeNull();
    expect(paceHold({ ...gate, sevenDaysUsd: 840 })).toBe("the last 7 days spent $840, a week at $120 a day");
    // The clause names the week's figure, not what was spent past it, with thousands and a quiet pace's cents.
    expect(paceHold({ ...gate, perDay: 2500, sevenDaysUsd: 18_000 })).toBe("the last 7 days spent $17,500, a week at $2,500 a day");
    expect(paceHold({ ...gate, perDay: 1.66, sevenDaysUsd: 12 })).toBe("the last 7 days spent $12, a week at $1.66 a day");
  });

  it("holds every start at a $0 pace, an incident's too, where no pace holds none (AFK-11299)", () => {
    const zero = { ...gate, perDay: 0 };
    expect(paceHold({ ...zero, sevenDaysUsd: 0 })).toBe("the last 7 days spent $0, a week at $0 a day");
    expect(paceHold({ ...zero, sevenDaysUsd: 0.01, incident: true })).toBe("the last 7 days spent $0, a week at $0 a day");
    expect(paceHold({ ...gate, perDay: null, sevenDaysUsd: 0 })).toBeNull();
    expect(paceHold({ ...gate, perDay: null, sevenDaysUsd: 0.01, incident: true })).toBeNull();
  });

  it("lets an incident spend past the pace up to 15% of its week, then holds it like the rest", () => {
    const reserve = INCIDENT_RESERVE * 7 * 120; // $126
    expect(paceHold({ ...gate, incident: true, sevenDaysUsd: 5000, incidentWeekUsd: reserve - 1 })).toBeNull();
    expect(paceHold({ ...gate, incident: true, sevenDaysUsd: 5000, incidentWeekUsd: reserve })).toBe("the last 7 days spent $840, a week at $120 a day");
  });

  it("reads a todo's live burn from its class: its cost over its running hours (AFK-1946)", () => {
    const split = { ...FIRST_GUESS, bySize: undefined, whole: undefined };
    expect(burnPerHour({ epicId: "e" }, split)).toBeCloseTo(15.6 / 1.35);
    expect(burnPerHour({ epicId: null }, split)).toBeCloseTo(5.5 / 0.74);
    // With no burn hours said, its running hours; with none at all, its elapsed hours.
    const k = { ...FIRST_GUESS.outside, burnHours: undefined, runHours: 0.5 };
    expect(burnPerHour({ epicId: null }, { ...split, outside: k })).toBeCloseTo(5.5 / 0.5);
    expect(burnPerHour({ epicId: null }, { ...split, outside: { ...k, runHours: 0 } })).toBeCloseTo(5.5 / 1.8);
  });

  it("weighs a todo by its size, and its filer's answers by the epic split (AFK-3407)", () => {
    const { S, XL } = FIRST_GUESS.bySize!;
    const whole = FIRST_GUESS.whole!;
    // A small todo in an epic: the small class's Do cost and running hours, the epic's filer cost.
    expect(expectedUsd({ epicId: "e", size: "S" }, FIRST_GUESS)).toBeCloseTo(S.doUsd + FIRST_GUESS.inEpic.filerUsd);
    expect(burnPerHour({ epicId: "e", size: "S" }, FIRST_GUESS)).toBeCloseTo((S.doUsd + FIRST_GUESS.inEpic.filerUsd) / S.burnHours!);
    expect(expectedUsd({ epicId: null, size: "XL" }, FIRST_GUESS)).toBeCloseTo(XL.doUsd + FIRST_GUESS.outside.filerUsd);
    // One afk hasn't sized takes the whole record's.
    expect(expectedUsd({ epicId: null, size: null }, FIRST_GUESS)).toBeCloseTo(whole.doUsd + FIRST_GUESS.outside.filerUsd);
    expect(expectedUsd({ epicId: null }, FIRST_GUESS)).toBeCloseTo(whole.doUsd + FIRST_GUESS.outside.filerUsd);
  });

  it("sums spend by lane, closed todos included, incidents apart", () => {
    const row = (over: Partial<PaceSpend>): PaceSpend => ({
      todoId: "t", productId: "p", epicId: null, creator: "agent", creatorSessionId: "do", filerPart: null, createdAt: "2026-10-01T00:00:00.000Z",
      incidentAt: null, todayUsd: 1, weekUsd: 2, sevenDaysUsd: 3, ...over,
    });
    const world = { epics: new Map(), explorations: new Map([["x1", { id: "x1", ref: "X-1", title: "x" }]]), placements: new Map() };
    const spend = laneSpendOf(
      [
        row({ todoId: "u1" }),
        row({ todoId: "r1", epicId: "e2", creatorSessionId: "x1", todayUsd: 4, weekUsd: 10, sevenDaysUsd: 12 }),
        row({ todoId: "e1", epicId: "e", todayUsd: 3, weekUsd: 3, sevenDaysUsd: 5 }),
        row({ todoId: "i1", incidentAt: "2026-10-02T00:00:00.000Z", todayUsd: 7, weekUsd: 20, sevenDaysUsd: 25 }),
        row({ todoId: "q1", productId: "q" }),
      ],
      () => world,
    ).get("p")!;
    expect(spend.today).toEqual({ upkeep: 1, roadmap: 7, incident: 7, overhead: 0 });
    expect(spend.week).toEqual({ upkeep: 2, roadmap: 13, incident: 20 });
    // The seven days the pace holds against (AFK-3595), beside the 24 hours that spread starts fairly.
    expect(spend.sevenDays).toEqual({ upkeep: 3, roadmap: 17, incident: 25, overhead: 0 });
    expect(pacedSevenDays(spend)).toBe(20);
    expect(spend.byTodoToday.get("r1")).toBe(4);
  });

  it("puts a product's spend on no todo in the overhead lane, by the hour, and spends it from the pace (AFK-1946, AFK-3595)", () => {
    const world = { epics: new Map(), explorations: new Map(), placements: new Map() };
    const h = (n: number) => `2026-10-25T${String(n).padStart(2, "0")}:00:00.000Z`;
    const d = (n: number) => `2026-10-21T${String(n).padStart(2, "0")}:00:00.000Z`;
    // $5 in the last 24 hours, and $4 four days before: the seven days hold both.
    const row = {
      todoId: "t", productId: "p", epicId: null, creator: "agent" as const, creatorSessionId: "do", filerPart: null, createdAt: h(0),
      incidentAt: null, lane: "roadmap" as const, todayUsd: 5, weekUsd: 9, sevenDaysUsd: 9,
      hours: { [h(9)]: 2, [h(10)]: 3 }, weekHours: { [d(9)]: 4, [h(9)]: 2, [h(10)]: 3 },
    };
    const fire = { ...row, todoId: "i", incidentAt: h(0), lane: "incident" as const, todayUsd: 4, weekUsd: 4, sevenDaysUsd: 4, hours: { [h(10)]: 4 }, weekHours: { [h(10)]: 4 } };
    // The product's whole spend: its todos', and $6 more at 9:00 and $1 at 11:00 on none, and $10 four days ago on none.
    const totals = [{ productId: "p", hours: { [h(9)]: 8, [h(10)]: 7, [h(11)]: 1 }, weekHours: { [d(9)]: 14, [h(9)]: 8, [h(10)]: 7, [h(11)]: 1 } }];
    const spend = laneSpendOf([row, fire], () => world, totals).get("p")!;
    expect(spend.today).toEqual({ roadmap: 5, upkeep: 0, incident: 4, overhead: 7 });
    expect(spend.sevenDays).toEqual({ roadmap: 9, upkeep: 0, incident: 4, overhead: 17 });
    expect(pacedSevenDays(spend)).toBe(26);
    // The incident's spend is past the pace, so not in the window the projection is seeded with, which is the seven days'.
    expect(spend.pacedHours).toEqual({ [d(9)]: 14, [h(9)]: 8, [h(10)]: 3, [h(11)]: 1 });
  });

  it("prices scheduled overhead from its cadence, and the rest at its mean a day (AFK-1946)", () => {
    const product = {
      rolesOn: ["tech_lead", "ux_manager", "security_lead"] as never[],
      archPassIntervalDays: 2, archPassIntervalCommits: null, uxPassIntervalDays: 7, securityPassIntervalDays: null, operationsPassIntervalDays: 28,
    };
    expect(cadenceIntervals(product)).toEqual({ "Codebase pass": 2, "UX pass": 7 });
    // A commit count beside the days makes the pass due at whichever comes first: it is priced with the rest.
    expect(cadenceIntervals({ ...product, archPassIntervalCommits: 200 })).toEqual({ "UX pass": 7 });
    // A role that's off has none, the product manager on beside it changing nothing (AFK-1955).
    expect(cadenceIntervals({ ...product, rolesOn: ["product_manager", "ux_manager"] as never[] })).toEqual({ "UX pass": 7 });
    const rate = overheadRate({
      intervals: { "Codebase pass": 2, "UX pass": 7 },
      runs: [
        { label: "Codebase pass", usd: 10 },
        { label: "Codebase pass", usd: 30 },
        { label: "Codebase pass", usd: 12 },
        { label: "Codebase pass", usd: 14 },
        { label: "Codebase pass", usd: 500 },
        { label: "UX pass", usd: 21 },
      ],
      overheadWeekUsd: 140 + 26 + 21,
      cadenceWeekUsd: { "Codebase pass": 26, "UX pass": 21, Demo: 50 },
    });
    // Its last four runs' median, $13, over 2 days; the UX pass's $21 over 7; and $140 of the rest over seven days,
    // of which the demo, with no cadence to price it, is shown apart at its mean (AFK-1947).
    expect(rate.byKind).toEqual({ "Codebase pass": 6.5, "UX pass": 3, Demo: 50 / 7, rest: 90 / 7 });
    expect(rate.perDay).toBeCloseTo(29.5);
  });

  it("prices a demo's run as its preparation's usual cost and the demo's together (AFK-1947)", () => {
    const rate = overheadRate({
      intervals: { Demo: 2 },
      runs: [
        { label: "Demo", part: "preparation", usd: 20 },
        { label: "Demo", part: "demo", usd: 6 },
        { label: "Demo", part: "preparation", usd: 24 },
        { label: "Demo", part: "demo", usd: 8 },
      ],
      overheadWeekUsd: 58,
      cadenceWeekUsd: { Demo: 58 },
    });
    // $22 and $7, the two medians, every 2 days.
    expect(rate.byKind).toEqual({ Demo: 14.5, rest: 0 });
  });

  it("shows the explorations and a pass its cadence doesn't price apart, at their mean, and the total unmoved (AFK-1947)", () => {
    const input = {
      intervals: { "UX pass": 7 },
      runs: [{ label: "UX pass", usd: 21 }],
      overheadWeekUsd: 21 + 630 + 70 + 70, // 791
      cadenceWeekUsd: { "UX pass": 21, Explorations: 630, "Codebase pass": 70 },
    };
    const rate = overheadRate(input);
    expect(rate.byKind).toEqual({ "UX pass": 3, Explorations: 90, "Codebase pass": 10, rest: 10 });
    // What it was before the kinds were shown apart: the priced kinds, and the rest of the week over seven days.
    expect(rate.perDay).toBeCloseTo(3 + (791 - 21) / 7);
  });

  it("counts a start, and its todo's own spend, in the lane it recorded, else its todo's row (AFK-2245)", () => {
    const world = { epics: new Map(), explorations: new Map(), placements: new Map() };
    const base = { productId: "p", epicId: null, creator: "agent" as const, creatorSessionId: "do", filerPart: null, createdAt: "2026-10-01T00:00:00.000Z", incidentAt: null };
    // An upkeep todo a placed row pulled starts as the Roadmap's; one before lanes were kept reads its row.
    const starts = laneStartsOf(
      [
        { ...base, todoId: "pulled", at: "2026-10-23T09:00:00.000Z", lane: "roadmap" },
        { ...base, todoId: "old", at: "2026-10-23T10:00:00.000Z" },
      ],
      () => world,
    ).get("p");
    expect(starts).toEqual(["roadmap", "upkeep"]);
    const spend = laneSpendOf(
      [
        { ...base, todoId: "pulled", lane: "roadmap", todayUsd: 3, weekUsd: 3 },
        // Its filer's share has no lane of its own.
        { ...base, todoId: "pulled", lane: null, todayUsd: 2, weekUsd: 2 },
      ],
      () => world,
    ).get("p")!;
    expect(spend.today).toEqual({ roadmap: 3, upkeep: 2, incident: 0, overhead: 0 });
    expect(spend.byTodoToday.get("pulled")).toBe(5);
  });
});
