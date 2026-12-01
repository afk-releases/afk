import { describe, expect, it } from "vitest";
import type { OrderRow, RowCounts } from "./order";
import { reachedStatuses, roadmapMilestones, type RoadmapInput } from "./roadmap-milestones";
import { journeysWords, reachedWords, standsWords } from "./roadmap-milestone-words";
import type { RoadmapMilestoneFacts } from "./store/roadmap";

// AFK-12522: the roadmap's list, worked out from the milestones, Plan's rows
// and Journeys' standings, with each state a row can show and its words.

const counts = (over: Partial<RowCounts> = {}): RowCounts => ({ done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0, ...over });

let filed = 0;
const fact = (id: string, over: Partial<RoadmapMilestoneFacts> = {}): RoadmapMilestoneFacts => ({
  id,
  ref: `FIX-${id}`,
  title: `Milestone ${id}`,
  state: "open",
  closedAt: null,
  createdAt: `2026-11-${String(10 + filed++).padStart(2, "0")}T09:00:00.000Z`,
  roadmapPosition: null,
  criteria: null,
  ...over,
});

type Row = RoadmapInput["rows"][number];
const row = (todoId: string, state: OrderRow["state"], over: Partial<Row> = {}): Row => ({
  kind: "milestone",
  state,
  todoId,
  place: null,
  counts: counts({ waiting: 1 }),
  ...over,
});

const input = (over: Partial<RoadmapInput>): RoadmapInput => ({
  facts: [],
  rows: [],
  heldWork: new Set(),
  reached: new Map(),
  journeys: new Map(),
  ...over,
});

describe("the roadmap's list of milestones", () => {
  it("orders reached, placed in Plan's order, Not placed yet, iced, then waiting for work by roadmap position", () => {
    const facts = [
      fact("w2", { roadmapPosition: 5 }),
      fact("p2"),
      fact("w3"),
      fact("held"),
      fact("r1", { state: "closed", closedAt: "2026-11-20T10:00:00.000Z", roadmapPosition: 1 }),
      fact("p1"),
      fact("ice"),
      fact("w1", { roadmapPosition: 3 }),
    ];
    const rows = [
      row("p1", "placed", { place: 1 }),
      row("p2", "placed", { place: 2 }),
      row("held", "held"),
      row("w1", "held"),
      row("w2", "held"),
      row("w3", "held"),
      row("ice", "iced"),
    ];
    const list = roadmapMilestones(input({ facts, rows, heldWork: new Set(["p1", "p2", "held", "ice"]), reached: new Map([["r1", counts({ done: 6 })]]) }));
    expect(list.map((m) => [m.ref, m.stands.kind])).toEqual([
      ["FIX-r1", "reached"],
      ["FIX-p1", "placed"],
      ["FIX-p2", "placed"],
      ["FIX-held", "not_placed"],
      ["FIX-ice", "iced"],
      ["FIX-w1", "waiting"],
      ["FIX-w2", "waiting"],
      // No position written: its filing order, after those with one.
      ["FIX-w3", "waiting"],
    ]);
  });

  it("orders placed ones by Plan's place, whatever their filing", () => {
    const list = roadmapMilestones(
      input({ facts: [fact("a"), fact("b")], rows: [row("b", "placed", { place: 1 }), row("a", "placed", { place: 2 })], heldWork: new Set(["a", "b"]) }),
    );
    expect(list.map((m) => m.ref)).toEqual(["FIX-b", "FIX-a"]);
  });

  it("reads under way while any of its todos is on Activity, a proof included, placed or not", () => {
    const list = roadmapMilestones(
      input({
        facts: [fact("a"), fact("b"), fact("c")],
        rows: [row("a", "placed", { place: 1, counts: counts({ running: 1 }) }), row("b", "held", { counts: counts({ proofRunning: 1, proof: 1 }) }), row("c", "placed", { place: 2, counts: counts({ ready: 2 }) })],
        heldWork: new Set(["a", "b", "c"]),
      }),
    );
    expect(list.map((m) => [m.ref, m.stands.kind])).toEqual([
      ["FIX-a", "under_way"],
      ["FIX-c", "placed"],
      ["FIX-b", "under_way"],
    ]);
  });

  it("gives a row Plan's counts, a reached one its closure's, and one waiting for work none", () => {
    const placed = counts({ done: 5, running: 2, ready: 1, waiting: 1 });
    const list = roadmapMilestones(
      input({
        facts: [fact("p"), fact("w"), fact("r", { state: "closed", closedAt: "2026-11-21T10:00:00.000Z" })],
        rows: [row("p", "placed", { place: 1, counts: placed }), row("w", "held")],
        heldWork: new Set(["p"]),
        reached: new Map([["r", counts({ done: 6 })]]),
      }),
    );
    expect(Object.fromEntries(list.map((m) => [m.ref, m.status]))).toEqual({ "FIX-r": counts({ done: 6 }), "FIX-p": placed, "FIX-w": null });
    expect(list[0].stands).toEqual({ kind: "reached", at: "2026-11-21T10:00:00.000Z" });
  });

  it("bars a reached milestone by its closure's done and open needs, and gives one with an empty closure no bar", () => {
    const statuses = reachedStatuses(new Map([["r", { done: 6, open: 1 }], ["empty", { done: 0, open: 0 }]]));
    expect(Object.fromEntries(statuses)).toEqual({ r: counts({ done: 6, waiting: 1 }) });
    const [m] = roadmapMilestones(input({ facts: [fact("empty", { state: "closed", closedAt: "2026-11-21T10:05:00.000Z" })], reached: statuses }));
    expect(m).toMatchObject({ stands: { kind: "reached" }, status: null });
  });

  it("reads a milestone with no row of its own as held, waiting for work where it never held any, with nothing counted", () => {
    const list = roadmapMilestones(input({ facts: [fact("x"), fact("y")], heldWork: new Set(["y"]) }));
    expect(list.map((m) => [m.ref, m.stands.kind, m.status])).toEqual([
      ["FIX-y", "not_placed", null],
      ["FIX-x", "waiting", null],
    ]);
  });

  it("names the standing of each journey its Journey: line names by ref, and no other", () => {
    const journeys = new Map([
      ["J-1", "accepted" as const],
      ["J-2", "being_built" as const],
      ["J-20", "waiting" as const],
    ]);
    const list = roadmapMilestones(
      input({
        facts: [fact("a", { criteria: "1. Members book.\nJourney: J-2, J-20" }), fact("b", { criteria: "1. It works. J-1 is mentioned, never named." })],
        rows: [row("a", "held"), row("b", "held")],
        journeys,
      }),
    );
    expect(list.map((m) => m.journeys)).toEqual([["being_built", "waiting"], []]);
  });
});

describe("a row's words", () => {
  // 10:05 UTC falls on the same day in every zone the moved-clock run reads, Chatham's +13:45 and Honolulu's -10:00.
  const now = new Date("2026-12-01T10:05:00.000Z");

  it("says where each milestone stands", () => {
    expect(standsWords({ kind: "reached", at: "2026-11-21T10:05:00.000Z" }, now)).toBe("Reached 21 Nov");
    expect(standsWords({ kind: "under_way" }, now)).toBe("Under way");
    expect(standsWords({ kind: "placed" }, now)).toBe("Placed");
    expect(standsWords({ kind: "not_placed" }, now)).toBe("Not placed yet");
    expect(standsWords({ kind: "iced" }, now)).toBe("Iced");
    expect(standsWords({ kind: "waiting" }, now)).toBe("Waiting for work");
  });

  it("says a moment reached today as its time, and one in another year with its year", () => {
    const today = new Date(now.getTime() - 60_000);
    expect(reachedWords(today.toISOString(), now)).toMatch(/^\d{2}:\d{2}$/);
    expect(reachedWords("2025-11-21T10:05:00.000Z", now)).toBe("21 Nov 2025");
  });

  it("counts the journeys and says their standing, each counted where they differ", () => {
    expect(journeysWords([])).toBeNull();
    expect(journeysWords(["accepted"])).toBe("1 journey · accepted");
    expect(journeysWords(["being_built", "being_built"])).toBe("2 journeys · being built");
    expect(journeysWords(["waiting", "being_built"])).toBe("2 journeys · 1 being built, 1 waiting for you");
  });
});
