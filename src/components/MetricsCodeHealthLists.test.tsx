// @vitest-environment jsdom
//
// AFK-11279: Code health's By week, Hotspots at main and By product, each in
// its own states, and accessible to axe (Q8).

import { cleanup, render, screen, within } from "@testing-library/react";
import { format } from "date-fns/format";
import { afterEach, describe, expect, it } from "vitest";
import { adoptedProduct, allClients, notAdoptedProduct } from "@/lib/metrics-code-health.fixture";
import { BY_PRODUCT_SPLIT, HOTSPOTS_SPLIT } from "./MetricsCodeHealth";
import { ByProduct, ByWeek, HOTSPOT_COLS, HOTSPOT_FLOORS, Hotspots, PRODUCT_COLS, PRODUCT_FLOORS } from "./MetricsCodeHealthLists";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

describe("By week", () => {
  it("shows a week before the count as not recorded, the week it began from its day, and a share below the target in peach", async () => {
    const s = adoptedProduct();
    const { container } = render(<ByWeek s={s} />);
    const weeks = within(screen.getByRole("region", { name: "By week" }));
    expect(weeks.getByText(`Not recorded before ${format(new Date(s.began.counts!), "d MMM")}.`)).toBeTruthy();
    expect(weeks.getByText(`From ${format(new Date(s.began.counts!), "d MMM")}`)).toBeTruthy();
    expect(weeks.getByText("So far")).toBeTruthy();
    expect(weeks.getByText("New or changed functions landed without a smell. The mark is the 98% target.")).toBeTruthy();
    // 8,904 of 9,121 is 97.6%, under 98%.
    expect(weeks.getByText("97.6%").className).toContain("text-warning");
    expect(weeks.getByText("99.2%").className).not.toContain("text-warning");
    // The axis starts at 90%, with the target and 100% beside it.
    expect(container.textContent).toContain("90%98%100%");
    await expectAccessible(document.body, "MetricsCodeHealthLists by week");
  });

  it("starts the track lower where a share is below 90%, with no mark where there is no target", () => {
    const s = notAdoptedProduct();
    s.weeks[2].landed = { newOrChanged: 1000, missed: 528, explained: 0, noReading: 0, filesUnread: 0, share: 0.472 };
    const { container } = render(<ByWeek s={s} />);
    expect(screen.getByText("47.2%")).toBeTruthy();
    expect(container.textContent).toContain("40%100%");
    expect(screen.getByText("No new or changed function landed.")).toBeTruthy();
    expect(screen.queryByText(/The mark is/)).toBeNull();
  });
});

describe("Hotspots at main", () => {
  it("lists each file with its functions and its own figures past a limit, and its landings", async () => {
    const s = adoptedProduct();
    render(<Hotspots s={s} hotspots={s.hotspots!} week={s.weeks[5]} />);
    const list = within(screen.getByRole("region", { name: "Hotspots at main" }));
    expect(list.getByText("Hotspots at main · 3")).toBeTruthy();
    expect(list.getAllByText("47 functions, and average complexity 7.7 (limit 3.9)").length).toBeGreaterThan(0);
    expect(list.getByText("391 files past a limit changed in the last four weeks. Ranked by functions past a limit times landings.")).toBeTruthy();
    // Stacked, a file's figures sit under its path, and hide where its table shows.
    expect(list.getByText("118 functions past a limit · 131 landings in 4 weeks").className).toContain("lg:@min-[456px]/hotspots:hidden");
    await expectAccessible(document.body, "MetricsCodeHealthLists hotspots");
  });

  it("says no file at main is past a limit, and says so where main wasn't read this week", () => {
    const s = adoptedProduct();
    render(<Hotspots s={s} hotspots={{ rows: [], changed: 0, withFindings: 0, past: 0 }} week={s.weeks[5]} />);
    expect(screen.getByText("No file at main is past a limit.")).toBeTruthy();
    cleanup();
    render(<Hotspots s={s} hotspots={{ rows: [], changed: 0, withFindings: 0, past: 0 }} week={{ ...s.weeks[5], main: null }} />);
    expect(screen.getByText("Not read this week.")).toBeTruthy();
  });
});

describe("By product", () => {
  it("gives each product its own target, a dash for refused where it hasn't adopted Code health, and Not read this week", async () => {
    const s = allClients();
    render(<ByProduct s={s} week={s.weeks[5]} />);
    const list = within(screen.getByRole("region", { name: "By product" }));
    expect(list.getByText("By product · 4")).toBeTruthy();
    expect(list.getAllByText("Target 98%")).toHaveLength(2);
    expect(list.getAllByText("No target")).toHaveLength(2);
    expect(list.getAllByText("Globex Ltd · hasn't adopted Code health")).toHaveLength(2);
    expect(list.getByText("Not read this week")).toBeTruthy();
    expect(list.getByText("100%")).toBeTruthy();
    // Stacked, each figure is a line under its label, which hides where the table heads it.
    expect(list.getAllByText("Past a limit at main")[1].className).toContain("lg:@min-[636px]/products:hidden");
    // Stacked, a product's name wraps whole; only the table truncates it.
    expect(list.getAllByText(s.byProduct[0].name)[0].className).toMatch(/^text-sm wrap-anywhere lg:@min-\[636px\]\/products:truncate$/);
    await expectAccessible(document.body, "MetricsCodeHealthLists by product");
  });
});

/** The desk tracks of a list's `cols`, the width its table shows from, and each track's floor in rem. */
function deskTracks(cols: string, name: string) {
  const m = new RegExp(`(?:^|\\s)lg:@min-\\[(\\d+)px\\]/${name}:grid-cols-\\[([^\\]]+)\\]`).exec(cols)!;
  // A fixed track's floor is its width, and a growing one's its minimum.
  const floors = m[2].split("_").map((track) => Number(/^(?:minmax\()?([\d.]+)rem/.exec(track)![1]));
  return { width: Number(m[1]), floors };
}

/** Every container width a list's drawn classes switch on, for its container's name. */
function switches(container: HTMLElement, name: string): Set<number> {
  const widths = new Set<number>();
  for (const el of container.querySelectorAll("*"))
    for (const w of el.getAttribute("class")?.matchAll(new RegExp(`lg:@min-\\[(\\d+)px\\]/${name}:`, "g")) ?? []) widths.add(Number(w[1]));
  return widths;
}

describe("Hotspots and By product fit their column at desk (AFK-11510)", () => {
  // Rows 12px apart (gap-x-3), the panel's sm:p-4 and 1px border a side, and sm:gap-4 beside By week's 26rem.
  const tableWidth = (floors: number[]) => floors.reduce((sum, rem) => sum + rem * 16, 0) + (floors.length - 1) * 12;
  const split = (constant: string) => /^@min-\[(\d+)px\]\/metrics:grid-cols-\[minmax\(0,(\d+)rem\)_minmax\(0,1fr\)\]$/.exec(constant)!;

  it("draws each list's table only where its panel holds every track at its floor, the title's 10rem included", () => {
    for (const [cols, floors, name] of [
      [HOTSPOT_COLS, HOTSPOT_FLOORS, "hotspots"],
      [PRODUCT_COLS, PRODUCT_FLOORS, "products"],
    ] as const) {
      const desk = deskTracks(cols, name);
      expect(desk.floors).toEqual(floors);
      expect(desk.width).toBe(tableWidth([...floors]));
    }
    expect(HOTSPOT_FLOORS[1]).toBe(10);
    expect(PRODUCT_FLOORS[0]).toBe(10);
    // Below lg the rows stack, whatever the panel holds: no desk class switches on the window alone.
    expect(`${HOTSPOT_COLS} ${PRODUCT_COLS}`).not.toMatch(/(?:^|\s)(?:max-)?md:/);
  });

  it("switches every part of a list on the one width", () => {
    const s = adoptedProduct();
    const hot = render(<Hotspots s={s} hotspots={s.hotspots!} week={s.weeks[5]} />);
    expect([...switches(hot.container, "hotspots")]).toEqual([deskTracks(HOTSPOT_COLS, "hotspots").width]);
    cleanup();
    const all = allClients();
    const by = render(<ByProduct s={all} week={all.weeks[5]} />);
    expect([...switches(by.container, "products")]).toEqual([deskTracks(PRODUCT_COLS, "products").width]);
  });

  it("puts By week beside a list only where the column holds By week, the gap and the list's table with its panel", () => {
    for (const [constant, cols, name] of [
      [HOTSPOTS_SPLIT, HOTSPOT_COLS, "hotspots"],
      [BY_PRODUCT_SPLIT, PRODUCT_COLS, "products"],
    ] as const) {
      const m = split(constant);
      expect(Number(m[1])).toBe(Number(m[2]) * 16 + 16 + deskTracks(cols, name).width + 2 * 16 + 2);
    }
  });
});
