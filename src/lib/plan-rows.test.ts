import { describe, expect, it } from "vitest";
import { AXIS, chartAxis, labelWidth, clockWords, doneByWords, dayMonth, holdWords, lastDatedEnd, dollars, orderTodos, paceDollars, sinceDay, spanOf, streamSpan, roomHoldOf, roomQueuedWords, todoStateWords, waitMark, workingWords, xOfHours, type PlanTodoState } from "./plan-rows";
import type { QueueProduct } from "./domain/chrome-status";

/** Plan's chart (AFK-6113, design 2bcd6571 v2): this week day by day, more days where the width allows, then weeks, then Later. */
describe("Plan's chart", () => {
  // Monday 9 Nov 2026 at 16:46 local, as the design was drawn.
  const now = new Date(2026, 10, 9, 16, 46).toISOString();
  const toMonday = (new Date(2026, 10, 16).getTime() - Date.parse(now)) / 3_600_000;
  const at = (d: Date) => (d.getTime() - Date.parse(now)) / 3_600_000;
  // The last dated end: Monday 30 Nov at noon, three weeks past this one.
  const last = at(new Date(2026, 10, 30, 12));

  it("draws only this week day by day, then three weeks, at the 355px the grid allows least", () => {
    const axis = chartAxis(now, 355, last);
    expect(axis.daysH).toBeCloseTo(toMonday);
    expect(axis.day).toBeGreaterThanOrEqual(AXIS.dayMin);
    expect(axis.day).toBeLessThanOrEqual(AXIS.dayMax);
    expect(axis.weeks).toBe(3);
    expect(axis.later).toBeCloseTo(355 - AXIS.later);
    expect(axis.labels.map((l) => l.text)).toEqual(expect.arrayContaining(["Now", "Wed", "16 Nov", "23 Nov", "Later"]));
    // A week's line stands for each week, labelled where its Monday has room.
    expect(axis.ticks.filter((t) => t.kind === "monday" && t.left > xOfHours(axis, axis.daysH))).toHaveLength(2);
    expect(axis.ticks.filter((t) => t.kind === "break")).toHaveLength(1);
  });

  it("keeps this week day by day at the 260px the grid allows least below a 1168px page, its weeks squeezed after (AFK-6342)", () => {
    const axis = chartAxis(now, 260, last);
    expect(axis.width).toBe(260);
    expect(axis.daysH).toBeCloseTo(toMonday);
    expect(axis.day).toBe(AXIS.dayMin);
    expect(axis.weeks).toBe(3);
    expect(axis.week).toBeGreaterThan(0);
    expect(axis.later).toBeCloseTo(260 - AXIS.later);
    expect(axis.labels.map((l) => l.text)).toEqual(["Now", "Wed", "Fri", "Sat", "Sun", "Later"]);
    // Nothing narrower is drawn: a cell measured under the floor draws at it.
    expect(chartAxis(now, 200, last).width).toBe(AXIS.min);
  });

  it("labels each week before any day, so a narrow chart drops a weekday first", () => {
    const axis = chartAxis(now, 400, last);
    expect(axis.weeks).toBe(3);
    const texts = axis.labels.map((l) => l.text);
    expect(texts).toEqual(expect.arrayContaining(["16 Nov", "23 Nov", "30 Nov"]));
  });

  it("spends spare width on a second week of days, never on days past 53px (a 1920px desk's chart)", () => {
    const axis = chartAxis(now, 640, last);
    expect(axis.daysH).toBeCloseTo(toMonday + 7 * 24);
    expect(axis.weeks).toBe(2);
    expect(axis.day).toBeLessThanOrEqual(AXIS.dayMax);
    expect(axis.labels.map((l) => l.text)).toContain("Mon 16");
    expect(axis.labels.map((l) => l.text)).toContain("23 Nov");
  });

  it("draws every week day by day where it all fits, and spends what is left on more days, never an empty stretch", () => {
    const axis = chartAxis(now, 1600, last);
    expect(axis.weeks).toBe(0);
    // A week past the last end's, so days at their widest would overfill the chart.
    expect(axis.daysH).toBeCloseTo(at(new Date(2026, 11, 14)));
    expect(axis.day).toBeGreaterThanOrEqual(AXIS.dayMin);
    expect(axis.day).toBeLessThan(AXIS.dayMax);
    expect(axis.later).toBeCloseTo(1600 - AXIS.later);
    expect(axis.ticks.some((t) => t.kind === "break")).toBe(false);
  });

  it("fills a wide chart with days where nothing is dated past this week", () => {
    const axis = chartAxis(now, 640, null);
    expect(axis.weeks).toBe(0);
    expect(axis.daysH).toBeCloseTo(toMonday + 7 * 24);
    expect(axis.later).toBeCloseTo(640 - AXIS.later);
    // A narrow one keeps to this week, its days as wide as they may be.
    const narrow = chartAxis(now, 355, null);
    expect(narrow.daysH).toBeCloseTo(toMonday);
    expect(narrow.day).toBeLessThanOrEqual(AXIS.dayMax);
  });

  for (const width of [260, 355, 480, 640, 900]) {
    it(`keeps each label clear of the one before and of Later's, at ${width}px through a week`, () => {
      for (let m = 0; m < 7 * 24 * 60; m += 37) {
        const { labels, later } = chartAxis(new Date(2026, 10, 9, 0, m).toISOString(), width, last + 24 * 7);
        for (const [i, l] of labels.entries()) {
          // Measured on a copy: "30 Nov" draws 41.7px, the estimate 42.1px.
          if (i > 0) expect(l.left).toBeGreaterThanOrEqual(labels[i - 1].left + labelWidth(labels[i - 1].text) + 1);
          if (l.text !== "Later") expect(l.left).toBeLessThan(later);
        }
        expect(labels[0].text).toBe("Now");
        expect(labels.at(-1)!.text).toBe("Later");
      }
    });
  }

  it("ends a stretch past the days drawn on its date in the weeks, never squeezed onto an edge", () => {
    const axis = chartAxis(now, 355, last);
    const daysEnd = xOfHours(axis, axis.daysH);
    // Wednesday 25 Nov at noon: halfway through the 23 Nov column.
    const wed = at(new Date(2026, 10, 25, 12));
    const span = spanOf(axis, axis.daysH + 24, wed);
    expect(span.left).toBeGreaterThan(daysEnd);
    expect(span.left + span.width).toBeCloseTo(daysEnd + axis.week + ((wed - axis.daysH - 7 * 24) / (7 * 24)) * axis.week);
    expect(span.left + span.width).toBeLessThan(axis.later);
    // Upkeep's stream, which outlasts every row, runs on to the chart's edge.
    expect(streamSpan(axis, last + 24 * 60).width).toBeCloseTo(355 - 4 - AXIS.past);
    expect(streamSpan(axis, wed).width).toBeCloseTo(span.left + span.width - AXIS.past);
  });

  it("never draws a span narrower than two pixels, and holds now at the strip's edge", () => {
    const axis = chartAxis(now, 355, last);
    expect(xOfHours(axis, -5)).toBe(AXIS.past);
    expect(spanOf(axis, 0, 0.1)).toEqual({ left: AXIS.past, width: 2 });
  });

  it("puts a dated wait on its day, in the weeks too, and an undated one under Later", () => {
    const axis = chartAxis(now, 355, last);
    const tue = new Date(2026, 10, 10, 16, 46).toISOString();
    expect(waitMark(axis, tue, now)).toEqual({ left: AXIS.past + axis.day, width: 8 });
    expect(waitMark(axis, new Date(2026, 10, 24).toISOString(), now).left).toBeLessThan(axis.later);
    expect(waitMark(axis, null, now).left).toBeGreaterThan(axis.later);
  });

  it("reaches to the last dated end of a placed row or an incident, and no held row's", () => {
    const row = (state: "placed" | "held", toH: number, until: string | null = null) =>
      ({ state, todos: [], bar: { segments: [{ kind: "work", fromH: 0, toH }], waits: until ? [{ ref: "X-1", until }] : [] } }) as never;
    const data = { now, rows: [row("placed", 30), row("held", 900)], incidents: [] };
    expect(lastDatedEnd(data)).toBe(30);
    expect(lastDatedEnd({ ...data, rows: [row("placed", 30, new Date(Date.parse(now) + 50 * 3_600_000).toISOString())] })).toBeCloseTo(50);
    expect(lastDatedEnd({ now, rows: [], incidents: [] })).toBeNull();
  });

  it("says a placed row's done-by as the day its bar ends, however far, or Later with nothing scheduled (AFK-3592, AFK-6113)", () => {
    const bar = (toH: number[]) => ({ segments: toH.map((h) => ({ kind: "work" as const, fromH: 0, toH: h })), beganBefore: false, runningNow: false, waits: [], ifPlacedLast: null });
    // From 09:00 local on Tue 20 Oct, built from local fields: noon UTC read Thu 22 Oct at Chatham's +13:45 (AFK-12491).
    const from = new Date(2026, 9, 20, 9).toISOString();
    expect(doneByWords(bar([5, 27]), from)).toBe("Wed 21 Oct");
    // Past the seventh day, about noon local on Fri 6 Nov, whatever daylight saving moved between.
    expect(doneByWords(bar([17 * 24 + 3]), from)).toBe("Fri 6 Nov");
    expect(doneByWords(bar([]), from)).toBe("Later");
  });

  it("says the day an ask reached you: its weekday within the week, else its date", () => {
    const now = "2026-10-19T11:45:00";
    expect(sinceDay("2026-10-19T08:00:00", now)).toBe("today");
    expect(sinceDay("2026-10-17T08:00:00", now)).toBe("Sat");
    expect(sinceDay("2026-10-08T08:00:00", now)).toBe("8 Oct");
    expect(dayMonth("2026-11-08T12:00:00")).toBe("8 Nov");
  });

  it("says a figure in whole dollars, and cents under a dollar", () => {
    expect(dollars(1447.4)).toBe("$1,447");
    expect(dollars(0.42)).toBe("$0.42");
    expect(dollars(0)).toBe("$0");
  });

  it("says a quiet product's pace in cents", () => {
    expect(paceDollars(0.3)).toBe("$0.30");
    expect(paceDollars(400)).toBe("$400");
  });
});

/* AFK-1509: what an unfolded todo's state says, and the order an unfolded row lists them in. */
describe("an unfolded todo's state", () => {
  const now = new Date(2026, 9, 19, 16, 23).toISOString();
  const at = (d: number, h: number, m: number) => new Date(2026, 9, d, h, m).toISOString();

  it("says each state in the design's words", () => {
    expect(todoStateWords({ kind: "working" }, now)).toBe("Working");
    expect(todoStateWords({ kind: "you", since: at(17, 9, 0) }, now)).toBe("Yours, in your Inbox since Sat");
    expect(todoStateWords({ kind: "you", line: "asks which" }, now)).toBe("Needs you");
    expect(todoStateWords({ kind: "resting", until: at(21, 8, 40), line: null }, now)).toBe("Resting until Wed 08:40");
    expect(todoStateWords({ kind: "activity", word: "resting", since: at(19, 15, 10), line: null }, now)).toBe("Resting since 15:10");
    expect(todoStateWords({ kind: "activity", word: "parked", since: null, line: null }, now)).toBe("Parked");
    // Written, not drawn (AFK-1747).
    expect(todoStateWords({ kind: "verify", round: 2, line: null }, now)).toBe("Waiting for the Verify · round 2");
    expect(todoStateWords({ kind: "stopped", words: "stopped by Ada" }, now)).toBe("Stopped by Ada");
    expect(todoStateWords({ kind: "queued", startsAt: at(19, 18, 48) }, now)).toBe("Queued, starts 18:48");
    expect(todoStateWords({ kind: "queued", startsAt: at(20, 9, 5) }, now)).toBe("Queued, starts Tue 09:05");
    expect(todoStateWords({ kind: "until", words: "until 21 Oct", at: "2026-10-21" }, now)).toBe("Waits until 21 Oct");
    expect(clockWords(at(30, 10, 0), now)).toBe("30 Oct 10:00");
  });

  it("says a queued todo held for room in a cell placed by Kubernetes without a time: the next start with how many wait ahead, a later one after it (AFK-6585)", () => {
    const products = [
      { productId: "p1", next: { ref: "FIX-22", at: 0 }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } },
      { productId: "p2", next: { ref: "FIX-30", at: 1 }, roomHold: null },
    ] as unknown as QueueProduct[];
    const room = roomHoldOf(products, "p1")!;
    expect(room).toEqual({ next: "FIX-22", cell: "Rehearsal cell", ahead: 2 });
    expect(roomHoldOf(products, "p2")).toBeNull();
    expect(roomHoldOf(products, "p3")).toBeNull();
    expect(roomHoldOf(undefined, "p1")).toBeNull();
    expect(roomQueuedWords("FIX-22", room)).toBe("Queued, waiting for room in Rehearsal cell, 2 ahead");
    expect(roomQueuedWords("FIX-23", room)).toBe("Queued, after room frees in Rehearsal cell");
  });

  it("says the next start waits for room on its pool's accounts, kept for their running sessions, and leaves a later one its schedule's words (AFK-12491)", () => {
    const R = "the room left on All clients' accounts is kept for the sessions running there";
    const products = [
      { productId: "p1", next: { ref: "FIX-22", at: 0 }, roomKept: { level: "All clients", line: R }, roomHold: { cellId: "c1", cell: "Rehearsal cell", ahead: 2 } },
    ] as unknown as QueueProduct[];
    const room = roomHoldOf(products, "p1")!;
    expect(room).toEqual({ next: "FIX-22", accounts: "All clients", line: R });
    expect(roomQueuedWords("FIX-22", room)).toBe("Queued, waiting for room on All clients' accounts");
    expect(roomQueuedWords("FIX-23", room)).toBeNull();
  });

  it("orders working, yours, Dos under way, queued by start, dated waits before needs, then stopped beside iced (AFK-5674)", () => {
    const t = (ref: string, state: PlanTodoState) => ({ ref, state });
    const listed = orderTodos([
      t("needs", { kind: "needs", refs: ["X-1"], more: 0 }),
      t("late", { kind: "until", words: "until 30 Oct", at: "2026-10-30" }),
      t("q2", { kind: "queued", startsAt: at(20, 9, 0) }),
      t("early", { kind: "until", words: "until 21 Oct", at: "2026-10-21" }),
      t("stopped", { kind: "stopped", words: "stopped" }),
      t("q1", { kind: "queued", startsAt: at(19, 18, 48) }),
      t("rest", { kind: "resting", until: at(21, 8, 40), line: null }),
      t("you", { kind: "you" }),
      t("work", { kind: "working" }),
      t("iced", { kind: "iced" }),
    ]);
    expect(listed.map((x) => x.ref)).toEqual(["work", "you", "rest", "q1", "q2", "early", "late", "needs", "stopped", "iced"]);
  });
});

/** The hold line under the Roadmap's toolbar (AFK-3147). */
describe("holdWords", () => {
  it("says until when to the nearest five minutes, and why", () => {
    const now = "2026-10-20T09:00:00.000Z";
    const at = "2026-10-20T14:38:00.000Z";
    const near = clockWords("2026-10-20T14:40:00.000Z", now);
    expect(holdWords({ kind: "meter", untilAt: at, clause: "Fixture Ltd's subscriptions are 12.3 points ahead of their weeks" }, now)).toBe(
      `New starts wait until about ${near}: Fixture Ltd's subscriptions are 12.3 points ahead of their weeks.`,
    );
    expect(holdWords({ kind: "account", untilAt: null, clause: "Max's accounts are all out of room" }, now)).toBe(
      "Nothing new starts: Max's accounts are all out of room.",
    );
  });
});

/* AFK-4027: how long a band's incident has worked. */
describe("workingWords", () => {
  it("says the minutes, then hours and minutes, and Working alone with no start", () => {
    const now = "2026-10-20T09:00:00.000Z";
    expect(workingWords("2026-10-20T08:19:00.000Z", now)).toBe("Working · 41 min");
    expect(workingWords("2026-10-20T06:55:00.000Z", now)).toBe("Working · 2 h 5 min");
    expect(workingWords("2026-10-20T07:00:00.000Z", now)).toBe("Working · 2 h");
    expect(workingWords(null, now)).toBe("Working");
  });
});
