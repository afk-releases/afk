import { describe, expect, it } from "vitest";
import { addDays, dayKey } from "./board-calendar";
import { joinTimes, standingOf, type StandingTodo } from "./milestone-eta";
import type { ClosureEdge } from "./store/needs";

/**
 * Where a milestone stands (AFK-2905), on a board in London at noon on
 * Monday 26 Oct 2026, the day after the clocks went back: each case built
 * from its needs' edges and closings as they stand.
 */
const ZONE = "Europe/London";
const NOW = Date.parse("2026-10-26T12:00:00Z");
const M = "milestone";

/** Noon `n` board days back from today. */
const ago = (n: number) => new Date(addDays(new Date(NOW), -n, ZONE).getTime() + 12 * 3_600_000).toISOString();
const day = (n: number) => dayKey(addDays(new Date(NOW), n, ZONE), ZONE);

class Board {
  todos = new Map<string, StandingTodo>();
  edges: ClosureEdge[] = [];
  private n = 0;

  /** A need under `parent`, added `added` days back (filed then too, unless `filed` says), closed `closed` days back. */
  need(opts: {
    parent?: string;
    added: number;
    filed?: number;
    closed?: number;
    outcome?: "done" | "wont_do";
    hold?: "trust" | "ask";
    id?: string;
    onActivity?: boolean;
    iced?: boolean;
  }) {
    const id = opts.id ?? `t${++this.n}`;
    if (!this.todos.has(id)) {
      this.todos.set(id, {
        id,
        state: opts.closed === undefined ? "open" : "closed",
        outcome: opts.closed === undefined ? null : (opts.outcome ?? "done"),
        hold: opts.hold ?? null,
        createdAt: ago(opts.filed ?? opts.added),
        closedAt: opts.closed === undefined ? null : ago(opts.closed),
        onActivityAt: opts.onActivity ? ago(0) : null,
        icedAt: opts.iced ? ago(1) : null,
      });
    }
    this.edges.push({ parent: opts.parent ?? M, id, addedAt: ago(opts.added), adder: { sessionId: `s-${id}` } });
    return id;
  }

  standing(markedAt: string | null = null) {
    const edges = [...this.edges].sort((a, b) => Date.parse(a.addedAt) - Date.parse(b.addedAt));
    return standingOf({ milestoneId: M, markedAt, edges, todos: this.todos, now: NOW, zone: ZONE });
  }
}

/** A milestone 30 days old with `left` open needs, then each of the last fourteen days' joins and closes. */
function history(left: number, perDay: (k: number) => { joined: number; closed: number }) {
  const b = new Board();
  for (let i = 0; i < left; i++) b.need({ added: 30 });
  for (let k = 1; k <= 14; k++) {
    const { joined, closed } = perDay(k);
    for (let i = 0; i < joined; i++) b.need({ added: k, filed: k });
    // A close on day k of a need that joined a month ago.
    for (let i = 0; i < closed; i++) b.need({ added: 30, closed: k });
  }
  return b;
}

describe("a milestone's standing", () => {
  it("counts what is left, with no date of its own: the schedule gives that (AFK-3146)", () => {
    const s = history(4, () => ({ joined: 0, closed: 2 })).standing();
    expect(s.left).toBe(4);
    expect(s).not.toHaveProperty("eta");
    expect(s).not.toHaveProperty("fortnight");
  });

  it("reads nothing left once every need it counts is done", () => {
    const b = new Board();
    b.need({ added: 20, closed: 3 });
    expect(b.standing().left).toBe(0);
  });
});

describe("a milestone younger than a week", () => {
  it("moves from when it became a milestone", () => {
    const b = new Board();
    // Made a milestone on Saturday, two days back, over needs filed two weeks ago and closing since.
    for (let i = 0; i < 6; i++) b.need({ added: 2, filed: 14 });
    for (let k = 3; k <= 13; k++) b.need({ added: 2, filed: 14, closed: k });
    // Since then one closed and two joined.
    const closing = b.need({ added: 2, filed: 14, closed: 0 });
    b.need({ added: 1 });
    b.need({ added: 1 });
    const s = b.standing();
    expect(s.movement).toEqual({ became: { day: day(-2), daysAgo: 2 }, was: 7, closed: 1, joined: 2 });
    expect(s.left).toBe(8);
    expect(s.movement.was + s.movement.joined - s.movement.closed).toBe(s.left);
    // Before it was a milestone its bars are empty; from Saturday's end on, what was left.
    expect(s.spark.map((d) => d.left)).toEqual([null, null, null, null, null, 7, 9]);
    expect(s.joined.map((j) => j.id)).not.toContain(closing);
  });
});

describe("what counts", () => {
  it("joins a need with two parents at the earliest whole path to it", () => {
    const b = new Board();
    const a = b.need({ added: 10 });
    const c = b.need({ added: 3 });
    // Under `a` since day 9, so on the milestone since then; under `c` since day 8, but `c` joined day 3.
    const shared = b.need({ parent: a, added: 9, id: "shared" });
    b.need({ parent: c, added: 8, id: "shared" });
    const joins = joinTimes(
      M,
      [...b.edges].sort((x, y) => Date.parse(x.addedAt) - Date.parse(y.addedAt)),
    );
    expect(new Date(joins.get(shared)!.at).toISOString()).toBe(ago(9));
    const s = b.standing();
    expect(s.left).toBe(3);
    // It joined nine days back, so not this week; `c` did.
    expect(s.joined.map((j) => j.id)).toEqual([c]);
  });

  it("keeps a won't-do need left, and never counts it closed", () => {
    const b = new Board();
    b.need({ added: 10, closed: 2, outcome: "wont_do" });
    b.need({ added: 10, closed: 2 });
    const s = b.standing();
    expect(s.left).toBe(1);
    expect(s.movement.closed).toBe(1);
  });

  it("never counts a need already done when it joined", () => {
    const b = new Board();
    b.need({ added: 1, filed: 10, closed: 5 });
    b.need({ added: 10 });
    const s = b.standing();
    expect(s.left).toBe(1);
    expect(s.movement).toMatchObject({ joined: 0, closed: 0 });
    expect(s.joined).toEqual([]);
  });

  it("leaves Ops policy amendments and asks out of every count, and lists them apart", () => {
    const b = new Board();
    b.need({ added: 10 });
    const trust = b.need({ added: 2, hold: "trust" });
    const ask = b.need({ added: 3, hold: "ask", closed: 1 });
    const s = b.standing();
    expect(s.left).toBe(1);
    expect(s.movement).toMatchObject({ joined: 0, closed: 0 });
    expect(s.apart.map((j) => j.id)).toEqual([trust, ask]);
  });

  it("counts what is in flight and what a person iced", () => {
    const b = new Board();
    b.need({ added: 10, onActivity: true });
    b.need({ added: 10, iced: true });
    b.need({ added: 10, hold: "ask", onActivity: true });
    expect(b.standing()).toMatchObject({ left: 2, inFlight: 1, iced: 1 });
  });
});

/* AFK-13313: the movement line never names a moment it didn't become one. */
describe("when it became a milestone", () => {
  it("is its mark, days ago, where it has no needs at all", () => {
    const s = new Board().standing(ago(2));
    expect(s.movement).toEqual({ became: { day: day(-2), daysAgo: 2 }, was: 0, closed: 0, joined: 0 });
    // The bars before its mark are blank, and from it level at nothing.
    expect(s.spark.map((b) => b.left)).toEqual([null, null, null, null, null, 0, 0]);
  });

  it("is its mark, ahead of a need added before it was marked", () => {
    const b = new Board();
    b.need({ added: 4 });
    expect(b.standing(ago(2)).movement.became).toEqual({ day: day(-2), daysAgo: 2 });
  });

  it("is not said where it has neither a mark nor a need: the line reads from a week ago", () => {
    const s = new Board().standing();
    expect(s.movement.became).toBeNull();
    expect(s.spark.every((b) => b.left === 0)).toBe(true);
  });
});

describe("the sparkline and the movement line", () => {
  it("agree: a week ago is the first bar's day end, and was + joined − closed is what's left now", () => {
    const b = history(6, (k) => ({ joined: k % 3 === 0 ? 2 : 0, closed: k % 2 === 0 ? 1 : 0 }));
    // Two joined and one closed today, after the last bar.
    b.need({ added: 0 });
    b.need({ added: 0 });
    b.need({ added: 30, closed: 0 });
    const s = b.standing();
    expect(s.movement.became).toBeNull();
    expect(s.spark).toHaveLength(7);
    // The first bar is the end of the day a week back, and the last yesterday's.
    expect(s.spark[0].day).toBe(day(-7));
    expect(s.spark[6].day).toBe(day(-1));
    expect(s.movement.was).toBe(s.spark[0].left);
    expect(s.movement.was + s.movement.joined - s.movement.closed).toBe(s.left);
    expect(s.joined).toHaveLength(s.movement.joined);
    expect(s.joined.map((j) => j.at)).toEqual([...s.joined.map((j) => j.at)].sort().reverse());
  });
});
