// @vitest-environment jsdom
//
// The Spend screen's own promises (AFK-317): with nothing recorded under Other
// the tab is an empty state and the legend reads $0; a row opens what it
// names; the stepper stops at both ends of the windows it is given; and a
// week that is over says so in words the running one does not use.

import { useState } from "react";
import { format } from "date-fns/format";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpendScreen } from "@/lib/domain/chrome-status";
import { ALL_SCOPE } from "@/lib/scope";
import { formatSpendUsd, parseDayKey } from "@/lib/spend-figures";
import SpendView, {
  BY_DAY_CHART,
  BY_DAY_COLUMNS,
  BY_DAY_MONTH,
  BY_DAY_MONTH_REM,
  BY_DAY_ROW_WIDEST_PX,
  BY_DAY_ROWS,
  BY_DAY_SPLIT,
  BY_DAY_WIDEST_PX,
  BY_PRODUCT_COLS,
  BY_PRODUCT_FLOORS,
} from "./SpendView";
import { expectAccessible } from "./test-a11y";

let payload: SpendScreen;
const setWeek = vi.fn();

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: payload, missing: false, refresh: vi.fn() }),
  useUrlState: (_key: string, fallback: string | null) => {
    // The tab lives in state here; the week is the spy the stepper is judged by.
    const [value, set] = useState(fallback);
    return _key === "week" ? [null, setWeek] : [value, set];
  },
}));

// The header carries the bell, the terminal button and the gauge — none of
// which is under test, and each wants the app's providers.
vi.mock("./PageHeader", () => ({
  default: ({ title, actions, controls }: { title: string; actions?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {controls}
      {actions}
    </header>
  ),
}));

const none = { usd: 0, count: 0 };
const day = (d: string, usd = 0) => ({
  day: d,
  usd,
  kinds: { todos: usd, explorations: 0, other: 0 },
  future: false,
});

function week(over: Partial<SpendScreen> = {}): SpendScreen {
  return {
    account: { id: "default", name: "Avery" },
    accounts: [{ id: "default", name: "Avery" }],
    scope: null,
    period: "week",
    paid: null,
    guessedUsd: 0,
    window: {
      startsAt: "2026-09-14T21:00:00.000Z",
      resetsAt: "2026-09-21T21:00:00.000Z",
      current: false,
      totalUsd: 50,
      busiestDay: { day: "2026-09-16", usd: 50 },
    },
    prev: null,
    next: "2026-09-28T21:00:00.000Z",
    kinds: {
      todos: { usd: 50, count: 1 },
      explorations: none,
      other: none,
    },
    todoCount: 1,
    days: [day("2026-09-16", 50)],
    products: [
      {
        productId: "p1",
        name: "Widget",
        sessions: 1,
        usd: 50,
        kinds: { todos: 50, explorations: 0, other: 0 },
      },
    ],
    todos: [
      {
        ref: "AFK-9",
        title: "A thing worth doing",
        href: "/products/p1?tab=todos&todo=AFK-9",
        product: "Widget",
        client: null,
        sessions: 1,
        usd: 50,
      },
    ],
    explorations: [],
    epics: [],
    other: [],
    ...over,
  };
}

afterEach(() => {
  cleanup();
  setWeek.mockClear();
});

describe("Spend", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    payload = week();
    render(<SpendView scope={ALL_SCOPE} />);
    await expectAccessible(document.body, "SpendView");
  });

  it("names the busiest day with its date, since a window can hold two of its weekday (AFK-4754)", () => {
    payload = week();
    render(<SpendView scope={ALL_SCOPE} />);
    expect(screen.getByText("on Wed 16 Sep, the busiest day")).toBeTruthy();
  });

  it("reads Other as $0 and its tab as an empty state when nothing is recorded", () => {
    payload = week();
    render(<SpendView scope={ALL_SCOPE} />);
    const legend = screen.getAllByText("Other")[0].closest("div")!;
    expect(within(legend).getByText("$0")).toBeTruthy();
    expect(screen.getByText("Eval runs and classifiers")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Other/ }));
    expect(screen.getByText(/Nothing recorded this week/)).toBeTruthy();
  });

  it("opens what a row names", () => {
    payload = week();
    render(<SpendView scope={ALL_SCOPE} />);
    const row = screen.getByText("A thing worth doing").closest("a")!;
    expect(row.getAttribute("href")).toBe("/products/p1?tab=todos&todo=AFK-9");
  });

  it("lists an eval run and a classifier under Other", () => {
    payload = week({
      kinds: {
        todos: { usd: 50, count: 1 },
        explorations: none,
        other: { usd: 6, count: 2 },
      },
      other: [
        {
          source: "eval",
          title: "afk · 6 cases, 36 runs · with-without",
          model: null,
          blurb: null,
          at: "2026-09-18T12:00:00.000Z",
          startedFrom: "AFK-302",
          product: "Widget",
          calls: 1,
          usd: 5,
        },
        {
          source: "classifier",
          title: "Rest verdict",
          model: "haiku",
          blurb: "after every turn",
          at: null,
          startedFrom: null,
          product: null,
          calls: 300,
          usd: 1,
        },
      ],
    });
    render(<SpendView scope={ALL_SCOPE} />);
    fireEvent.click(screen.getByRole("tab", { name: /Other/ }));
    expect(screen.getByText(/started from AFK-302/)).toBeTruthy();
    expect(screen.getByText("Rest verdict")).toBeTruthy();
    expect(screen.getByText("Haiku · after every turn")).toBeTruthy();
    expect(screen.getByText("300 calls")).toBeTruthy();
  });

  it("stops the stepper at the earliest window, and names a week that is over", () => {
    payload = week();
    render(<SpendView scope={ALL_SCOPE} />);
    expect((screen.getByLabelText("Previous week") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Next week"));
    expect(setWeek).toHaveBeenCalledWith("2026-09-28T21:00:00.000Z");
    expect(screen.getByText(/spent that week/)).toBeTruthy();
    expect(screen.getByText(/^Ended /)).toBeTruthy();
  });

  it("says the running week is running", () => {
    payload = week({
      window: { ...week().window!, current: true, resetsAt: "2026-09-28T21:00:00.000Z" },
      next: null,
      prev: "2026-09-21T21:00:00.000Z",
    });
    render(<SpendView scope={ALL_SCOPE} />);
    expect(screen.getByText(/spent this week/)).toBeTruthy();
    expect((screen.getByLabelText("Next week") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows dollars only: no percentage and no limit bar (AFK-914)", () => {
    payload = week();
    const { container } = render(<SpendView scope={ALL_SCOPE} />);
    expect(container.textContent).not.toMatch(/%/);
    expect(screen.queryByRole("meter")).toBeNull();
    // The register of other services' quotas (AFK-349) stays; the Claude limit does not.
    expect(container.textContent).not.toMatch(/weekly limit|of the limit/i);
  });
});

/* AFK-830: at a client or a product, every figure is the scope's. */
describe("Spend at a scope", () => {
  it("leads with what the scope spent, in dollars, and no share of the account (AFK-914)", () => {
    payload = week({ scope: { kind: "product", name: "Widget" } });
    const { container } = render(<SpendView scope={ALL_SCOPE} />);
    expect(screen.getByText(/spent that week on Widget/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/%/);
    expect(screen.queryByRole("meter")).toBeNull();
  });
});

/* AFK-6742: a Kiro seat's month shows its dollars, with the credits at its price beside them, and no budgets. */
describe("Spend on a Kiro seat", () => {
  it("reads the month card's line as the seat's credits at its price, with no budget cells", async () => {
    payload = week({
      account: { id: "k1", name: "Studio seat" },
      accounts: [{ id: "k1", name: "Studio seat" }],
      period: "month",
      credits: { provider: "kiro", credits: 20, price: 0.04 },
      window: { startsAt: new Date(2026, 10, 1).toISOString(), resetsAt: new Date(2026, 11, 1).toISOString(), current: true, totalUsd: 0.8, busiestDay: null },
    });
    render(<SpendView scope={ALL_SCOPE} />);
    const month = screen.getByRole("region", { name: "The month" });
    expect(within(month).getByText(/Kiro · 20 credits at \$0\.04 a credit · resets 1 Dec/)).toBeTruthy();
    expect(within(month).getByText("$0.80")).toBeTruthy();
    expect(within(month).getByText(/spent in November/)).toBeTruthy();
    expect(within(month).queryByText(/priced at a guessed rate/)).toBeNull();
    await expectAccessible(document.body, "SpendView");
  });
});

describe("Spend on a Kiro seat's Other (AFK-6742)", () => {
  it("names the credits Kiro's reading counted and no session reported, which Other's figure counts", () => {
    payload = week({
      account: { id: "k1", name: "Studio seat" },
      accounts: [{ id: "k1", name: "Studio seat" }],
      period: "month",
      credits: { provider: "kiro", credits: 45, price: 0.04 },
      window: { startsAt: new Date(2026, 10, 1).toISOString(), resetsAt: new Date(2026, 11, 1).toISOString(), current: true, totalUsd: 1.8, busiestDay: null },
      kinds: { todos: { usd: 0.8, count: 1 }, explorations: none, other: { usd: 1, count: 1 } },
      other: [{ source: "seat", title: "counted from Kiro's credits reading", model: null, blurb: null, at: null, startedFrom: null, product: null, calls: 1, usd: 1 }],
    });
    render(<SpendView scope={ALL_SCOPE} />);
    const month = screen.getByRole("region", { name: "The month" });
    expect(within(month).getByText(/1 row counted from Kiro's credits/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Other/ }));
    expect(screen.getByText("counted from Kiro's credits reading")).toBeTruthy();
    expect(screen.getByText("credits no session of afk's reported")).toBeTruthy();
    expect(screen.getByText("Kiro seat")).toBeTruthy();
  });
});

describe("By day beside By product (AFK-9920)", () => {
  it("sits side by side only from lg and where Spend's column holds By day's 32rem, the gap and By product at its floors", () => {
    const lg = /(?:^|\s)lg:grid-cols-\[([^\]]+)\]/.exec(BY_PRODUCT_COLS)![1].split("_");
    expect(lg.length).toBe(BY_PRODUCT_FLOORS.length);
    // A fixed column's floor is its width, and a growing one's is its minmax's least.
    lg.forEach((track, i) => {
      const floor = /^([\d.]+)rem$/.exec(track) ?? /^minmax\(([\d.]+)rem,[\d.]*fr\)$/.exec(track);
      expect(floor, track).not.toBeNull();
      expect(BY_PRODUCT_FLOORS[i]).toBe(Number(floor![1]));
    });
    // Below lg the rows are the phone's: no desk track before it.
    expect(BY_PRODUCT_COLS).not.toMatch(/(?:^|\s)(?:sm|md):grid-cols/);
    const split = /^lg:@min-\[(\d+)px\]\/spend:grid-cols-\[minmax\(0,(\d+)rem\)_minmax\(0,1fr\)\]$/.exec(BY_DAY_SPLIT)!;
    // Rows 12px apart (gap-x-3), the panel's p-4 and 1px border a side, and gap-4 between the two.
    const byProduct = BY_PRODUCT_FLOORS.reduce((sum, rem) => sum + rem * 16, 0) + (lg.length - 1) * 12 + 2 * 16 + 2;
    expect(Number(split[1])).toBe(Number(split[2]) * 16 + 16 + byProduct);
  });

  it("wraps a product's name on a phone and cuts it only from lg, with its sessions under it", () => {
    const name = "a-product-name-forty-characters-long-xyz";
    payload = week({ products: [{ ...week().products[0], name, sessions: 1234 }] } as Partial<SpendScreen>);
    render(<SpendView scope={ALL_SCOPE} />);
    const byProduct = screen.getByRole("region", { name: "By product" });
    const cell = within(byProduct).getByText(name);
    expect(cell.className).toMatch(/(?:^|\s)wrap-anywhere(?:\s|$)/);
    expect(cell.className).not.toMatch(/(?:^|\s)truncate(?:\s|$)/);
    expect(cell.className).toMatch(/(?:^|\s)lg:truncate(?:\s|$)/);
    expect(within(byProduct).getByText("1234 sessions")).toBeTruthy();
  });
});

describe("By day as a row for each day (AFK-10190)", () => {
  it("turns into rows below lg wherever its columns can't each hold a seven-figure day, and only there", () => {
    const chart = /^max-lg:@max-\[(\d+)rem\]\/byday:hidden$/.exec(BY_DAY_CHART)!;
    const rows = /^hidden max-lg:@max-\[(\d+)rem\]\/byday:flex$/.exec(BY_DAY_ROWS)!;
    expect(chart[1]).toBe(rows[1]);
    // The columns, 10px apart (gap-2.5), each hold the widest figure: 43rem is
    // the least whole rem that does.
    const needs = BY_DAY_COLUMNS * BY_DAY_WIDEST_PX + (BY_DAY_COLUMNS - 1) * 10;
    expect(Number(chart[1]) * 16).toBeGreaterThanOrEqual(needs);
    expect((Number(chart[1]) - 1) * 16).toBeLessThan(needs);
    // The widest is a seven-figure sum, as By product's dollars allow.
    expect(formatSpendUsd(9_999_999, "whole")).toHaveLength(10);
    payload = week({ days: Array.from({ length: BY_DAY_COLUMNS }, (_, i) => day(`2026-09-${15 + i}`, 10 + i)) });
    render(<SpendView scope={ALL_SCOPE} />);
    const byDay = screen.getByRole("region", { name: "By day" });
    expect(byDay.className).toMatch(/(?:^|\s)@container\/byday(?:\s|$)/);
    const bars = byDay.querySelector(".relative.grid")!;
    expect(bars.className).toMatch(/(?:^|\s)gap-2\.5(?:\s|$)/);
  });

  it("gives each day a row with its figure, a dash for a day not yet come, and the busiest read from the days alone", async () => {
    payload = week({
      paid: {
        provider: "anthropic",
        stopLine: null,
        periods: [{ period: "daily", budgetUsd: 5000 } as never],
      } as never,
      days: [day("2026-09-15", 2342), day("2026-09-16", 0), day("2026-09-17", 3127), { ...day("2026-09-18"), future: true }],
    });
    render(<SpendView scope={ALL_SCOPE} />);
    const byDay = screen.getByRole("region", { name: "By day" });
    const list = within(byDay).getByRole("list");
    expect(list.className.split(" ")).toEqual(expect.arrayContaining(BY_DAY_ROWS.split(" ")));
    const items = within(list).getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["Tue 15$2,342", "Wed 16$0", "Thu 17$3,127", "Fri 18—"]);
    // The budget tops every day, yet Thursday is still the busiest.
    expect(within(list).getByText("$3,127").className).toMatch(/(?:^|\s)font-medium(?:\s|$)/);
    expect(within(list).getByText("$2,342").className).not.toMatch(/font-medium/);
    const chartFigure = within(byDay).getAllByText("$3,127").find((e) => !list.contains(e))!;
    expect(chartFigure.className).toMatch(/(?:^|\s)font-medium(?:\s|$)/);
    // The budget's tick crosses every track, the empty ones included.
    expect(list.querySelectorAll(".border-dashed")).toHaveLength(4);
    await expectAccessible(document.body, "SpendView");
  });
});

describe("A paid account's month as a row a day (AFK-10449)", () => {
  const paid = (budgetUsd: number) =>
    ({
      provider: "anthropic",
      stopLine: null,
      periods: [{ period: "daily", budgetUsd, spentUsd: 0, guessedUsd: 0, label: "Today", resets: "at 00:00", reached: false } as never],
    }) as never;
  const month = (budgetUsd: number) =>
    week({
      period: "month",
      paid: paid(budgetUsd),
      days: Array.from({ length: 30 }, (_, i) =>
        i < 26 ? day(`2026-11-${String(i + 1).padStart(2, "0")}`, i % 5 === 0 ? 10_000 + i * 113 : 1_000 + i * 97) : { ...day(`2026-11-${i + 1}`), future: true },
      ),
    });

  it("flows its rows into columns that each hold the widest row", () => {
    const cols = /^block columns-\[(\d+)rem\] gap-x-6$/.exec(BY_DAY_MONTH)!;
    expect(Number(cols[1])).toBe(BY_DAY_MONTH_REM);
    // The widest row: the widest day label (61px), the 12px gap and a
    // seven-figure sum (102px), at the phone's 17px.
    expect(BY_DAY_ROW_WIDEST_PX).toBe(61 + 12 + 102);
    expect(formatSpendUsd(5_000_000, "whole")).toHaveLength(10);
    expect(BY_DAY_MONTH_REM * 16).toBeGreaterThanOrEqual(BY_DAY_ROW_WIDEST_PX);
  });

  it("gives every day its figure on its row, never in a title, full width above By product", async () => {
    payload = month(5000);
    render(<SpendView scope={ALL_SCOPE} />);
    const byDay = screen.getByRole("region", { name: "By day" });
    // A month never draws the chart, so nothing of By day hides in a title.
    expect(byDay.querySelector("[title]")).toBeNull();
    const list = within(byDay).getByRole("list");
    expect(list.className).toBe(BY_DAY_MONTH);
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(30);
    payload.days.forEach((d, i) => {
      expect(items[i].textContent).toBe(`${format(parseDayKey(d.day), "EEE d")}${d.future ? "—" : formatSpendUsd(d.usd, "whole")}`);
      expect(items[i].className).toMatch(/(?:^|\s)break-inside-avoid(?:\s|$)/);
    });
    // The month takes Spend's whole width: the split is a week's alone.
    for (const c of BY_DAY_SPLIT.split(" ")) expect(byDay.parentElement!.className.split(" ")).not.toContain(c);
    await expectAccessible(document.body, "SpendView");
  });

  it("keeps the budget's tick inside its track at a budget of $0 and at one that tops every day", () => {
    const lefts = (budget: number) => {
      payload = month(budget);
      render(<SpendView scope={ALL_SCOPE} />);
      const ticks = [...screen.getByRole("region", { name: "By day" }).querySelectorAll<HTMLElement>("li .border-dashed")];
      // The tick's left is its share of the track less its own 1px.
      const out = ticks.map((t) => {
        expect(t.style.left).toContain("(100% - 1px)");
        return Number(/[\d.]+/.exec(t.style.left.replace("100%", "").replace("1px", ""))![0]);
      });
      cleanup();
      return out;
    };
    expect(lefts(0)).toEqual(Array(30).fill(0));
    expect(lefts(50_000)).toEqual(Array(30).fill(1));
  });
});

describe("Spend's account switcher (AFK-9920)", () => {
  it("scrolls its tabs in a strip of their own, so many accounts never scroll Spend's column", () => {
    const accounts = ["Avery", "A model account named at length", "Another long model account"].map((name, i) => ({ id: `a${i}`, name }));
    payload = week({ account: accounts[0], accounts });
    render(<SpendView scope={ALL_SCOPE} />);
    const strip = screen.getByRole("tablist", { name: "Model account" }).parentElement!;
    expect(strip.className).toMatch(/(?:^|\s)overflow-x-auto(?:\s|$)/);
  });
});
