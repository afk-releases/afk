// @vitest-environment jsdom
//
// AFK-11722: Metrics' Longest waits on you, Cost per done todo, Asks by week
// and Hand-overs by week cut no title or figure. Each desk row draws only
// where its panel holds every track at its floor, switched by a container
// query read back here from the floors, and a week's parts wrap whole.
// AFK-11775: By week, Filed and closed and By product do the same.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { AsksWeek, FlowWeek, LongestWaitRow, MetricsScreen, WithoutYouWeek } from "@/lib/domain/chrome-status";
import { ASKS_COLS, ASKS_FLOORS, AsksByWeek, BY_PRODUCT_COLS, BY_PRODUCT_FLOORS, ByProduct, ByWeek, CostPerTodo, FiledAndClosed, FLOW_COUNTS, HandsByWeek, KIND_COLS, KIND_FLOORS, LongestWaits, UNIT_COST_SPLIT, WAIT_COLS, WAIT_FLOORS, WEEK_COUNTS, WEEK_GAP_WIDE, WEEK_ONE_LINE, WEEK_WIDEST } from "./MetricsView";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const HOUR = 3_600_000;
const wait = (ref: string, title: string): LongestWaitRow => ({
  ref,
  title,
  kind: "feature",
  hold: null,
  product: "Twenty-six character name",
  href: `/todos/${ref}`,
  waitMs: 5 * HOUR,
  askedMs: 4 * HOUR,
  stuckMs: HOUR,
  mostly: "asked",
  waits: 12,
  latest: "Which currency should totals show?",
});
const week = (monday: string, over: Partial<AsksWeek> = {}): AsksWeek => ({
  monday,
  current: false,
  filed: 20,
  byWall: { none: 2, not_invited: 12, named_person: 12, identity_check: 3, physical: 3 },
  done: 12,
  handedBack: 12,
  handedBackByYou: 1,
  sentBack: 11,
  declined: 10,
  handsPut: 12,
  handsByWall: { not_invited: 12, named_person: 5, identity_check: 0, physical: 3 },
  ...over,
});
const costScreen = {
  week: { monday: "2026-10-19", startsAt: "2026-10-19T00:00:00.000Z", endsAt: "2026-10-26T00:00:00.000Z", current: true },
  withoutYou: { weeks: [{ monday: "2026-09-14" }] },
  unitCost: {
    kinds: [
      { kind: "feature", medians: [4, 3.5, null, 3, 2.8, 2.5], counts: [3, 4, 0, 5, 6, 4] },
      { kind: "research", medians: [1, 1.2, 0.9, 1.1, 1, 0.8], counts: [5, 4, 6, 3, 4, 125] },
    ],
  },
} as unknown as MetricsScreen;

/** A track's floor in px: its width where fixed, its minimum where it grows. */
const px = (track: string) => {
  const m = /^(?:minmax\()?([\d.]+)(px|rem)/.exec(track)!;
  return Number(m[1]) * (m[2] === "rem" ? 16 : 1);
};

/** The desk tracks of a list's `cols`, the width its desk row draws from, and each track's floor in px. */
function deskTracks(cols: string, variant: string, name: string) {
  const m = new RegExp(`(?:^|\\s)${variant}:@min-\\[(\\d+)px\\]/${name}:grid-cols-\\[([^\\]]+)\\]`).exec(cols)!;
  return { width: Number(m[1]), floors: m[2].split("_").map(px) };
}

/** Every container width a list's drawn classes switch on, for its container's name. */
function switches(container: HTMLElement, name: string): Set<number> {
  const widths = new Set<number>();
  for (const el of container.querySelectorAll("*"))
    for (const w of el.getAttribute("class")?.matchAll(new RegExp(`@min-\\[(\\d+)px\\]/${name}:`, "g")) ?? []) widths.add(Number(w[1]));
  return widths;
}

const sum = (floors: number[], gap: number) => floors.reduce((a, b) => a + b, 0) + (floors.length - 1) * gap;

describe("Longest waits on you draws its desk row only where the panel holds every floor (AFK-11722)", () => {
  it("switches at the floors' sum and six 10px gaps, the title's 10rem and a nine-character ref included", () => {
    const desk = deskTracks(WAIT_COLS, "lg", "waits");
    expect(desk.floors).toEqual(WAIT_FLOORS.map(px));
    expect(desk.width).toBe(sum(desk.floors, 10));
    expect(WAIT_FLOORS[2]).toBe("10rem");
    expect(WAIT_FLOORS[6]).toBe("8rem");
    // 64px holds AFK-11510 at the desk's 12px mono, drawn on one line.
    expect(WAIT_FLOORS[1]).toBe("64px");
  });

  it("switches every part of a row on that one width, and on no window width alone", () => {
    const { container } = render(<LongestWaits rows={[wait("AFK-11510", "A long title"), wait("AFK-11722", "Another")]} recorded />);
    expect([...switches(container, "waits")]).toEqual([deskTracks(WAIT_COLS, "lg", "waits").width]);
    expect(container.innerHTML).not.toMatch(/(?:^|[\s"])(?:max-)?md:/);
    expect(screen.getAllByText("AFK-11510")[0].className).toContain("whitespace-nowrap");
    // Stacked, nothing truncates: only the desk row cuts, at its floors.
    for (const el of container.querySelectorAll("[class*='truncate']")) expect(el.className).toMatch(/(?:^|\s)lg:@min-\[676px\]\/waits:(?:block|truncate)|^hidden /);
  });
});

describe("Cost per done todo names each kind (AFK-11722)", () => {
  it("draws its desk row only where the panel holds every floor, the kind's 5rem included", () => {
    const desk = deskTracks(KIND_COLS, "lg", "kinds");
    expect(desk.floors).toEqual(KIND_FLOORS.map(px));
    expect(desk.width).toBe(sum(desk.floors, 12));
    expect(KIND_FLOORS[1]).toBe("5rem");
    const { container } = render(<CostPerTodo screen={costScreen} />);
    expect([...switches(container, "kinds")]).toEqual([desk.width]);
    expect(container.innerHTML).not.toMatch(/(?:^|[\s"])(?:max-)?md:|truncate/);
  });

  it("sets Overhead beside it only where the column holds the table, its panel, the gap and Overhead's floor", () => {
    const m = /^@min-\[(\d+)px\]\/metrics:grid-cols-\[minmax\((\d+)px,1\.4fr\)_minmax\((\d+)px,1fr\)\] @min-\[(\d+)px\]\/metrics:items-start$/.exec(UNIT_COST_SPLIT)!;
    const [width, cost, overhead, again] = [m[1], m[2], m[3], m[4]].map(Number);
    // The panel's sm:p-4 and 1px border a side, and the row's sm:gap-4.
    expect(cost).toBe(deskTracks(KIND_COLS, "lg", "kinds").width + 2 * 16 + 2);
    expect(overhead).toBe(22.5 * 16 + 2 * 16 + 2);
    expect(width).toBe(cost + 16 + overhead);
    expect(again).toBe(width);
  });
});

describe("Asks by week and Hand-overs by week cut no figure (AFK-11722)", () => {
  it("keeps Walls a track of its own only where the panel holds 31rem, and puts the walls beneath below it", () => {
    const desk = deskTracks(ASKS_COLS, "sm", "asks");
    expect(desk.floors).toEqual(ASKS_FLOORS.map(px));
    expect(desk.width).toBe(sum(desk.floors, 12));
    expect(desk.width).toBe(31 * 16);
    const { container } = render(<AsksByWeek weeks={[week("2026-05-25"), week("2026-10-19", { handedBack: 0, sentBack: 0, declined: 0, byWall: { none: 0, not_invited: 0, named_person: 0, identity_check: 0, physical: 0 } })]} />);
    expect([...switches(container, "asks")]).toEqual([desk.width]);
    const walls = screen.getAllByText("· 12 kept for a named person")[0].closest(".col-start-2")!;
    expect(walls.className).toContain("sm:@min-[496px]/asks:col-auto");
    expect(screen.getByText("Walls").className).toContain("hidden");
  });

  it("draws every part whole, wraps between parts, and leaves nothing to a hover title", async () => {
    const { container } = render(<AsksByWeek weeks={[week("2026-05-25")]} />);
    const list = within(screen.getByRole("region", { name: "Asks by week" }));
    for (const part of ["· 1 by a person", "· 11 sent back", "· 10 declined", "12 no machine access", "· 12 kept for a named person", "· 3 physical", "· 2 with no wall"])
      expect(list.getByText(part).className).toBe("inline-block");
    expect(container.querySelector("[title]")).toBeNull();
    expect(container.innerHTML).not.toContain("truncate");
    // Cells sit on their first line, and a week's label keeps one.
    expect(container.querySelectorAll(".items-center")).toHaveLength(0);
    expect(list.getByText("25 May").closest(".grid")!.className).toContain("whitespace-nowrap");
    await expectAccessible(document.body, "MetricsViewLists asks by week");
  });

  it("puts a week's hand-over walls on a line beneath below sm, whole and untitled", async () => {
    const { container } = render(<HandsByWeek weeks={[week("2026-10-12"), week("2026-10-19", { handsPut: 0, handsByWall: { not_invited: 0, named_person: 0, identity_check: 0, physical: 0 } })]} />);
    const list = within(screen.getByRole("region", { name: "Hand-overs by week" }));
    const walls = list.getByText("12 no machine access").closest(".whitespace-normal")!;
    expect(walls.className).toContain("max-sm:col-start-2");
    expect(list.getByText("· 5 kept for a named person").className).toBe("inline-block");
    expect(list.getByText("—")).toBeTruthy();
    expect(container.querySelector("[title]")).toBeNull();
    expect(container.innerHTML).not.toContain("truncate");
    await expectAccessible(document.body, "MetricsViewLists hand-overs by week");
  });
});

const MONDAYS = ["2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23"];
const flowWeek = (monday: string, i: number): FlowWeek => ({
  monday,
  current: i === 5,
  filed: [769, 912, 1101, 987, 1036, 1438][i],
  done: [535, 879, 1011, 1202, 1124, 1471][i],
  wontDo: 1,
  led: 8,
  leadMs: 30 * HOUR,
  waitingMs: 10 * HOUR,
  workingMs: 20 * HOUR,
});
const doWeek = (monday: string, i: number): WithoutYouWeek => ({
  monday,
  current: i === 5,
  doEnded: [435, 612, 701, 884, 790, 652][i],
  handsOff: 400,
  waitingMs: HOUR,
  askedMs: HOUR,
  stuckMs: HOUR,
  answered: 5,
  cameToYou: 3,
  cards: 6,
  questionCards: 4,
  permissionCards: 2,
});

/** A switch's width, from a `@min-[Npx]/name:` prefix. */
const at = (prefix: string) => Number(/^@min-\[(\d+)px\]\/weeks:$/.exec(prefix)![1]);
/** Six columns' width where each holds `widest`, `gap` apart. */
const six = (widest: number, gap: number) => 6 * widest + 5 * gap;
/** A week chart's content at a 320 window: the page's p-4, the panel's p-3.5 and 1px border a side. */
const AT_320 = 320 - 2 * 16 - 2 * 14 - 2;

describe("Metrics' week charts switch on their own width, from the widest they set (AFK-11775)", () => {
  it("sets a week's label on one line only where six columns, 8px apart, hold 28 May, and its day above its month below", () => {
    expect(at(WEEK_ONE_LINE)).toBe(six(WEEK_WIDEST.label, 8));
    // The columns widen to 14px or 12px apart only past the one-line switch, where each still holds the label.
    expect(at(WEEK_GAP_WIDE)).toBeGreaterThan(at(WEEK_ONE_LINE));
    expect((at(WEEK_GAP_WIDE) - 5 * 14) / 6).toBeGreaterThanOrEqual(WEEK_WIDEST.label);
    // At a 320 window, each column holds the month alone, and By week's 100%.
    const column320 = (AT_320 - 5 * 8) / 6;
    expect(column320).toBeGreaterThanOrEqual(Math.max(WEEK_WIDEST.month, WEEK_WIDEST.percent));
    expect(AT_320).toBeLessThan(at(WEEK_ONE_LINE));
  });

  it("sets Filed and closed's counts, each with its word, only where six columns hold 00,000 closed, 14px apart", () => {
    expect(at(FLOW_COUNTS)).toBe(six(WEEK_WIDEST.closed, 14));
    expect(at(FLOW_COUNTS)).toBeGreaterThanOrEqual(at(WEEK_GAP_WIDE));
    const { container } = render(<FiledAndClosed weeks={MONDAYS.map(flowWeek)} />);
    expect([...switches(container, "weeks")].sort()).toEqual([at(WEEK_ONE_LINE), at(WEEK_GAP_WIDE), at(FLOW_COUNTS)].sort());
    for (const grid of container.querySelectorAll(".grid-cols-6")) expect(grid.className).not.toMatch(/(?:^|\s)(?:max-)?(?:sm|md|lg):/);
    const counts = screen.getByText("1,438 filed").parentElement!;
    expect(counts.className).toBe("hidden flex-col @min-[616px]/weeks:flex");
    expect(within(counts).getByText("1,472 closed")).toBeTruthy();
    expect(container.textContent).not.toContain("·");
    // The label's day and month, on one line from the switch and one above the other below it.
    const label = screen.getByText("23").parentElement!;
    expect(label.className).toBe("flex flex-col @min-[316px]/weeks:block");
    expect(label.textContent).toBe("23 Nov");
  });

  it("sets By week's count above its word only where six columns hold 00,000, and its percent at the labels' size", () => {
    expect(at(WEEK_COUNTS)).toBe(six(WEEK_WIDEST.count, 8));
    expect(at(WEEK_COUNTS)).toBeLessThan(at(WEEK_GAP_WIDE));
    const { container } = render(<ByWeek weeks={[...MONDAYS.slice(0, 5).map(doWeek), { ...doWeek(MONDAYS[5], 5), doEnded: 1000 }]} />);
    expect([...switches(container, "weeks")].sort()).toEqual([at(WEEK_ONE_LINE), at(WEEK_COUNTS), at(WEEK_GAP_WIDE)].sort());
    for (const grid of container.querySelectorAll(".grid-cols-6")) expect(grid.className).not.toMatch(/(?:^|\s)(?:max-)?(?:sm|md|lg):/);
    const busiest = screen.getByText("884").parentElement!;
    expect(busiest.className).toBe("hidden flex-col @min-[328px]/weeks:flex");
    expect(within(busiest).getByText("Do")).toBeTruthy();
    expect(within(screen.getByText("1,000").parentElement!).getByText("so far")).toBeTruthy();
    const percent = screen.getAllByText("92%")[0];
    expect(percent.className).toMatch(/^text-2xs /);
  });
});

describe("By product draws its desk row only where its panel holds every floor (AFK-11775)", () => {
  const desk = () => {
    const m = /(?:^|\s)@min-\[(\d+)px\]\/byproduct:grid-cols-\[([^\]]+)\]/.exec(BY_PRODUCT_COLS)!;
    return { width: Number(m[1]), tracks: m[2].split("_") };
  };

  it("switches at the floors' sum and four 12px gaps, and draws no track below its floor", () => {
    const { width, tracks } = desk();
    expect(tracks.map(px)).toEqual(BY_PRODUCT_FLOORS.map(px));
    expect(width).toBe(sum(BY_PRODUCT_FLOORS.map(px), 12));
    for (const track of tracks) expect(track).not.toMatch(/^minmax\(0,/);
    expect(BY_PRODUCT_FLOORS[0]).toBe("8rem");
    // Hands-off: a 2rem bar, the 8px gap and the 44px box (w-11) that holds 100% at 17px.
    expect(px(BY_PRODUCT_FLOORS[2])).toBe(32 + 8 + 44);
  });

  it("switches every part of a row on that one width, and on no window width", () => {
    const rows = [{ productId: "p1", name: "Twenty-six character name.", doEnded: 20000, handsOff: 20000, waitingMs: 20000 * HOUR, cameToYou: 20000 }];
    const { container } = render(<ByProduct rows={rows} />);
    expect([...switches(container, "byproduct")]).toEqual([desk().width]);
    for (const el of container.querySelectorAll(".grid, .grid *")) expect(el.getAttribute("class") ?? "").not.toMatch(/(?:^|\s)(?:max-)?(?:sm|md|lg):/);
    expect(screen.getByText("100%").className).toContain("@min-[484px]/byproduct:w-11");
    expect(screen.getByText("Do").className).toBe("hidden text-right @min-[484px]/byproduct:block");
    expect(screen.getAllByText("20,000")).toHaveLength(2);
  });
});
