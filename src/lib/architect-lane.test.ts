import { describe, expect, it } from "vitest";
import {
  checkLanes,
  laneReading,
  laneTold,
  laneVerdict,
  mergePairs,
  runLaneCheck,
  runPairCheck,
  type LaneWorld,
} from "./architect-lane";
import type { ChangeTogether, Part } from "./change-together";
import type { Proposal } from "./domain/activity";
import type { Product } from "./domain/products";
import type { ArchitectState, LaneVerdict, PairReading } from "./domain/sessions";
import type { LaneFigure } from "./line-speed";

const M = 60_000;
const NOW = new Date("2026-11-13T12:00:00.000Z");

const repo = (name: string): Part => ({ key: `repo:${name}`, kind: "repo", name, repo: name, dir: null });
const image = (r: string, dir: string): Part => ({ key: `image:${r}/${dir}/Dockerfile`, kind: "image", name: dir, repo: r, dir });

/** A lane of 20 busy hours, `over` of them over an hour. */
const lane = (over: number, busyHours = 20): LaneFigure => ({ productId: "p", repo: "app", busyHours, over, peak: 14, holdMs: 7.3 * M });

/** What changes together: `agent`'s crossing, and the two repos' shared changes. */
function together(agent: { touching: number; crossed: number }, pair: { either: number; both: number } = { either: 40, both: 4 }): ChangeTogether {
  return {
    changes: 120,
    parts: [
      { part: repo("app"), touching: 100, crossed: 4 },
      { part: repo("ops"), touching: 20, crossed: 4 },
      { part: image("app", "agent"), ...agent },
      { part: image("app", "web"), touching: 30, crossed: 20 },
    ],
    pairs: [{ a: repo("app"), b: repo("ops"), ...pair }],
  };
}

describe("the lane", () => {
  it("is under pressure where a quarter or more of at least 10 busy hours were over", () => {
    expect(laneReading(lane(5), null).pressed).toBe(true);
    expect(laneReading(lane(4), null).pressed).toBe(false);
    expect(laneReading(lane(9, 9), null).pressed).toBe(false);
  });
});

describe("the rule (AFK-2434)", () => {
  it("splits only a part of the full lane's repo that fewer than one change in ten crosses, on at least 10 changes", () => {
    const v = laneVerdict(laneReading(lane(8), null), together({ touching: 40, crossed: 3 }), NOW.toISOString());
    expect(v.split.map((p) => p.key)).toEqual(["image:app/agent/Dockerfile"]);
    expect(v.relief).toBe(false);
    // One in ten exactly is no clean boundary, nor is a part touched by under 10.
    expect(laneVerdict(laneReading(lane(8), null), together({ touching: 40, crossed: 4 }), NOW.toISOString()).split).toEqual([]);
    expect(laneVerdict(laneReading(lane(8), null), together({ touching: 9, crossed: 0 }), NOW.toISOString()).split).toEqual([]);
  });

  it("says the cheaper relief comes first where the lane is full with no clean boundary", () => {
    const v = laneVerdict(laneReading(lane(8), null), together({ touching: 40, crossed: 30 }), NOW.toISOString());
    expect(v.split).toEqual([]);
    expect(v.relief).toBe(true);
  });

  it("splits nothing, and asks no relief, where the lane isn't under pressure, however clean a boundary", () => {
    const v = laneVerdict(laneReading(lane(2), null), together({ touching: 40, crossed: 0 }), NOW.toISOString());
    expect([v.split, v.relief]).toEqual([[], false]);
  });

  it("merges two repos where more than one change in three that touches either touches both", () => {
    expect(mergePairs(together({ touching: 0, crossed: 0 }, { either: 30, both: 11 }))).toEqual([{ a: "app", b: "ops", either: 30, both: 11 }]);
    expect(mergePairs(together({ touching: 0, crossed: 0 }, { either: 30, both: 10 }))).toEqual([]);
    expect(mergePairs(together({ touching: 0, crossed: 0 }, { either: 9, both: 9 }))).toEqual([]);
  });
});

/** A scripted world: one product with the architect on and accepted, its state kept in memory. */
function world(o: { lanes: LaneFigure[]; together: ChangeTogether; repos?: string[]; accepted?: boolean; how?: "told" | "dropped"; open?: Proposal[] }) {
  const product = {
    id: "p",
    name: "Shop",
    slug: "shop",
    status: "active",
    rolesOn: ["architect"],
    repos: (o.repos ?? ["app", "ops"]).map((name) => ({ name, lander: true })),
  } as unknown as Product;
  const state = { laneToldKey: null, laneToldAt: null, laneReadAt: null, lane: null, pairs: [], pairsTold: [] } as unknown as ArchitectState;
  const tells: { key: string; words: string }[] = [];
  let reads = 0;
  const w: LaneWorld = {
    product: async (id) => (id === "p" ? product : null),
    accepted: async () => o.accepted ?? true,
    lanes: async () => o.lanes,
    together: async () => {
      reads++;
      return o.together;
    },
    state: async () => state,
    stampLane: async (_p, at, lane: LaneVerdict, told) => {
      Object.assign(state, { lane, laneReadAt: at, ...(told ? { laneToldKey: told, laneToldAt: at } : {}) });
    },
    stampPairs: async (_p, pairs: readonly PairReading[], told) => {
      Object.assign(state, { pairs: [...pairs], pairsTold: [...told] });
    },
    openProposals: async () => o.open ?? [],
    tell: async (_p, key, _label, task) => {
      tells.push({ key, words: String(task) });
      return o.how ?? "told";
    },
  };
  return { w, state, tells, reads: () => reads };
}

const later = (h: number) => new Date(NOW.getTime() + h * 3_600_000);

describe("the lane check", () => {
  it("tells the architect of a part that may split, with the figures, once a spell, and again once a spell is past its day's hold", async () => {
    const t = world({ lanes: [lane(8)], together: together({ touching: 40, crossed: 2 }) });
    const first = await runLaneCheck("p", "app", { nowMs: 13 * M, thenMs: 10 * M }, NOW, t.w);
    expect(first.ran && first.told).toBe(true);
    expect(t.tells.map((x) => x.key)).toEqual(["architect_lane"]);
    expect(t.tells[0].words).toContain("8 of its 20 busy hours");
    expect(t.tells[0].words).toContain("`image:app/agent/Dockerfile` (agent, agent/): crossed by 2 of 40 recent changes");
    expect(t.tells[0].words).toContain("propose_shape");

    // The next hour, the same spell: told already.
    expect((await runLaneCheck("p", "app", null, later(1), t.w)).ran).toBe(true);
    expect(t.tells).toHaveLength(1);
    // Read every hour, so a spell lasting days stays one spell.
    for (let h = 2; h <= 30; h++) await runLaneCheck("p", "app", null, later(h), t.w);
    expect(t.tells).toHaveLength(1);
    // Unread for over a day, then full again: a new spell.
    await runLaneCheck("p", "app", null, later(60), t.w);
    expect(t.tells).toHaveLength(2);
  });

  it("ends a spell after more than a day of reads that find the lane clear, so a full lane back after it is told again (2.17)", async () => {
    const lanes = [lane(8)];
    const t = world({ lanes, together: together({ touching: 40, crossed: 2 }) });
    await runLaneCheck("p", "app", null, NOW, t.w);
    expect(t.tells).toHaveLength(1);
    // The queue's week-on-week rise can keep firing hourly after the lane clears: each read finds it clear.
    lanes[0] = lane(2);
    for (let h = 1; h <= 72; h++) await runLaneCheck("p", "app", null, later(h), t.w);
    lanes[0] = lane(8);
    await runLaneCheck("p", "app", null, later(73), t.w);
    expect(t.tells).toHaveLength(2);
  });

  it("keeps the tell across a clear stretch shorter than a day", async () => {
    const lanes = [lane(8)];
    const t = world({ lanes, together: together({ touching: 40, crossed: 2 }) });
    await runLaneCheck("p", "app", null, NOW, t.w);
    lanes[0] = lane(2);
    for (let h = 1; h <= 20; h++) await runLaneCheck("p", "app", null, later(h), t.w);
    lanes[0] = lane(8);
    await runLaneCheck("p", "app", null, later(21), t.w);
    expect(t.tells).toHaveLength(1);
  });

  it("records that the cheaper relief comes first and tells nobody where no part has a clean boundary", async () => {
    const t = world({ lanes: [lane(8)], together: together({ touching: 40, crossed: 30 }) });
    const r = await runLaneCheck("p", "app", null, NOW, t.w);
    expect(r.ran && !r.told && r.why).toBe("no part has a clean boundary: the cheaper relief comes first");
    expect(t.state.lane?.relief).toBe(true);
    expect(t.tells).toEqual([]);
  });

  it("reads nothing of git and tells nobody where the lane isn't under pressure", async () => {
    const t = world({ lanes: [lane(2)], together: together({ touching: 40, crossed: 0 }) });
    const r = await runLaneCheck("p", "app", null, NOW, t.w);
    expect(r.ran && r.why).toBe("the lane isn't under pressure");
    expect(t.reads()).toBe(0);
    expect(t.state.lane?.lane.pressed).toBe(false);
  });

  it("tells nobody while a split of the repo waits in the Inbox, and tries again where the words reached nobody", async () => {
    const waiting = { state: "open", fromJob: "architect", figures: { kind: "split", lane: { repo: "app" } } } as unknown as Proposal;
    const t = world({ lanes: [lane(8)], together: together({ touching: 40, crossed: 2 }), open: [waiting] });
    expect((await runLaneCheck("p", "app", null, NOW, t.w)).ran).toBe(true);
    expect(t.tells).toEqual([]);

    const d = world({ lanes: [lane(8)], together: together({ touching: 40, crossed: 2 }), how: "dropped" });
    await runLaneCheck("p", "app", null, NOW, d.w);
    expect(d.state.laneToldKey).toBeNull();
    expect(laneTold(d.state, d.state.lane!, later(1))).toBe(false);
  });

  it("does nothing until the Architecture is accepted, and checkLanes takes the reading's rises", async () => {
    const t = world({ lanes: [lane(8)], together: together({ touching: 40, crossed: 2 }), accepted: false });
    const [r] = await checkLanes([{ productId: "p", repo: "app", nowMs: 13 * M, thenMs: 10 * M }], NOW, t.w);
    expect(r.ran).toBe(false);
    expect(t.tells).toEqual([]);
  });
});

describe("the pair check", () => {
  it("tells a pair over a third once, forgets it once it falls back, and tells it again when it returns", async () => {
    const over = together({ touching: 0, crossed: 0 }, { either: 30, both: 12 });
    const t = world({ lanes: [], together: over });
    expect(await runPairCheck("p", t.w)).toMatchObject({ ran: true, told: [{ a: "app", b: "ops" }] });
    expect(t.tells[0].words).toContain("12 of the 30 recent changes touching either touched both");
    await runPairCheck("p", t.w);
    expect(t.tells).toHaveLength(1);

    Object.assign(over, together({ touching: 0, crossed: 0 }, { either: 30, both: 5 }));
    await runPairCheck("p", t.w);
    expect(t.state.pairsTold).toEqual([]);
    Object.assign(over, together({ touching: 0, crossed: 0 }, { either: 30, both: 12 }));
    await runPairCheck("p", t.w);
    expect(t.tells).toHaveLength(2);
  });

  it("reads no pair on a product of one repo", async () => {
    const t = world({ lanes: [], together: together({ touching: 0, crossed: 0 }, { either: 30, both: 30 }), repos: ["app"] });
    expect(await runPairCheck("p", t.w)).toEqual({ ran: true, pairs: [], told: [] });
    expect(t.reads()).toBe(0);
  });
});
