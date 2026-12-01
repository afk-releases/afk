// @vitest-environment jsdom
//
// The usage meters (AFK-2084): each meter in a card is named by the words
// beside it, and each meter inside a status-bar button is hidden, since the
// button's own name already says the figure.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountBudgetStatus, AccountLimitStatus, AppStatus, BudgetPeriodStatus } from "@/lib/domain/chrome-status";
import LimitGauge from "./LimitGauge";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

let status: Partial<AppStatus> = {};
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status }));

const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;

function subscription(accountId: string, accountName: string, readAt = ago(2 * MIN)): AccountLimitStatus {
  return {
    accountId,
    accountName,
    isDefault: accountId === "a1",
    week: { utilization: 42, resetsAt: soon, stale: false, readAt },
    fiveHour: { utilization: 10, resetsAt: soon, stale: false, readAt },
    todayUsd: 12,
    todayPercent: 3,
    weekUsd: 80,
    approx: false,
    startsWait: false,
  };
}

function period(p: BudgetPeriodStatus["period"], label: string, budgetUsd: number | null): BudgetPeriodStatus {
  return { period: p, budgetUsd, spentUsd: 20, guessedUsd: 0, startsAt: soon, resetsAt: soon, resets: "at 00:00", label, reached: false };
}

function paid(accountName: string): AccountBudgetStatus {
  const periods = [period("daily", "Today", 50), period("weekly", "This week", 200), period("monthly", "October", 600)];
  return { accountId: "b1", accountName, provider: "anthropic", isDefault: false, periods, nearest: periods[0], stopLine: null };
}

/** Every meter on the page has a name or is hidden from the tree. */
function meterNames(): string[] {
  const meters = [...document.body.querySelectorAll('[role="meter"]')];
  for (const m of meters) {
    expect(m.getAttribute("aria-label") || m.getAttribute("aria-hidden") === "true", m.outerHTML).toBeTruthy();
  }
  return meters.filter((m) => m.getAttribute("aria-hidden") !== "true").map((m) => m.getAttribute("aria-label")!);
}

describe("LimitGauge's meters", () => {
  it("hides the bar's meter and names the subscription card's by its window", async () => {
    status = { limits: [subscription("a1", "Acme")], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    expect(meterNames()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /^Week 42% of the limit used/ }));
    expect(meterNames()).toEqual(["Weekly limit", "5-hour window"]);
    expect(screen.getByRole("meter", { name: "Weekly limit" }).getAttribute("aria-valuenow")).toBe("42");
    await expectAccessible(document.body, "LimitGauge");
  });

  it("hides the bar's budget meter and names the budget card's by account and period", async () => {
    status = { limits: [subscription("a1", "Acme")], budgets: [paid("Globex")] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    expect(meterNames()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /^Globex \$20\.00\/50 today/ }));
    expect(meterNames()).toEqual([
      "Globex's budget for today",
      "Globex's budget for this week",
      "Globex's budget for October",
    ]);
    await expectAccessible(document.body, "LimitGauge");
  });

  it("names every account's meters on the phone's card", async () => {
    status = { limits: [subscription("a1", "Acme"), subscription("a2", "Initech")], budgets: [paid("Globex")] } as Partial<AppStatus>;
    render(<LimitGauge variant="icon" />);
    fireEvent.click(screen.getByRole("button", { name: /weekly limit/ }));
    expect(meterNames()).toEqual([
      "Acme's weekly limit",
      "Acme's 5-hour window",
      "Initech's weekly limit",
      "Initech's 5-hour window",
      "Globex's budget for today",
      "Globex's budget for this week",
      "Globex's budget for October",
    ]);
    await expectAccessible(document.body, "LimitGauge");
  });
});

// AFK-2692: an account nothing runs on keeps its last reading indefinitely,
// so a meter says how old its figure is.
describe("LimitGauge's reading age", () => {
  it("names a reading two days old as old on the bar and on the card", async () => {
    status = { limits: [subscription("a1", "Acme", ago(2 * DAY + 3 * MIN))], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    const button = screen.getByRole("button", { name: /^Week 42% · 2d old, of the limit used, pace/ });
    expect(button.textContent).toContain("42% · 2d old");
    expect(button.getAttribute("title")).toContain("42% · read 2 days ago ·");
    fireEvent.click(button);
    expect(screen.getAllByText(/· Read 2 days ago$/)).toHaveLength(2);
    await expectAccessible(document.body, "LimitGauge");
  });

  it("shows a reading two minutes old as now: no age on the bar or the card", () => {
    status = { limits: [subscription("a1", "Acme")], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    const button = screen.getByRole("button", { name: /^Week 42% of the limit used, pace/ });
    expect(button.textContent).not.toContain("old");
    fireEvent.click(button);
    expect(screen.queryByText(/Read .* ago/)).toBeNull();
  });

  it("says the age on the card past 15 minutes, and on the bar only past an hour", () => {
    status = { limits: [subscription("a1", "Acme", ago(40 * MIN))], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    const button = screen.getByRole("button", { name: /^Week 42% of the limit used, pace/ });
    expect(button.textContent).not.toContain("old");
    fireEvent.click(button);
    expect(screen.getAllByText(/· Read 40 minutes ago$/)).toHaveLength(2);
  });

  it("carries the age in the phone icon's name and tooltip", () => {
    status = { limits: [subscription("a1", "Acme", ago(3 * 3_600_000 + MIN))], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="icon" />);
    const icon = screen.getByRole("button", { name: /^Weekly limit 42 percent used, read 3 hours ago, pace/ });
    expect(icon.getAttribute("title")).toContain("42% · read 3 hours ago ·");
  });
});


// AFK-2088: a status-bar button that shows words is named by them first, in
// the order it shows them, and adds to them only after (WCAG 2.5.3).
describe("LimitGauge's status-bar buttons are named by what they show", () => {
  it("names a plan account's by its account and figure, then the limit and the pace", () => {
    status = { limits: [subscription("a1", "Acme"), subscription("a2", "Initech")], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    screen.getByRole("button", { name: /^Acme 42% of the weekly limit used, pace \d+ percent/ });
  });

  it("names a paid account's by its account and figure, then the budget", () => {
    status = { limits: [subscription("a1", "Acme")], budgets: [paid("Globex")] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    screen.getByRole("button", { name: "Globex $20.00/50 today, 40% of the daily budget spent" });
  });

  it("names a lone paid account's by its period and figure, saying the period once", () => {
    status = { limits: [], budgets: [paid("Globex")] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    const button = screen.getByRole("button", { name: "Today $20.00/50, 40% of the daily budget spent" });
    expect(button.textContent).not.toMatch(/today/);
  });

  it("names a paid account with no budget by its spend today", () => {
    const b = paid("Globex");
    const periods = b.periods.map((p) => ({ ...p, budgetUsd: null }));
    status = { limits: [subscription("a1", "Acme")], budgets: [{ ...b, periods, nearest: null }] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    screen.getByRole("button", { name: "Globex $20.00 today, no budget set" });
  });
});

/* AFK-6742: a Kiro seat's one window is its month of credits. */
describe("LimitGauge on a Kiro seat", () => {
  const monthStarts = new Date(Date.now() - 10 * DAY).toISOString();
  const monthEnds = new Date(Date.now() + 20 * DAY).toISOString();
  const seat = (accountId: string, accountName: string): AccountLimitStatus => ({
    accountId,
    accountName,
    provider: "kiro",
    isDefault: false,
    week: { utilization: 30, resetsAt: monthEnds, startsAt: monthStarts, stale: false, readAt: ago(2 * MIN) },
    fiveHour: null,
    todayUsd: 0,
    todayPercent: null,
    weekUsd: 0,
    approx: false,
  });

  it("is Credits alone, named for the month's Kiro credits and its pace, and its card one Monthly credits meter", async () => {
    status = { limits: [seat("k1", "Studio seat")], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    const button = screen.getByRole("button", { name: "Credits 30% , of the month's Kiro credits used, pace 33 percent" });
    fireEvent.click(button);
    expect(meterNames()).toEqual(["Monthly credits"]);
    expect(screen.queryByText("5-hour window")).toBeNull();
    expect(screen.queryByText("this week")).toBeNull();
    await expectAccessible(document.body, "LimitGauge");
  });

  it("says new starts wait where the meter guard reads the seat, in its name and on its card, at desk and on a phone (AFK-10678)", async () => {
    status = { limits: [{ ...seat("k1", "Studio seat"), startsWait: true }], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    const button = screen.getByRole("button", { name: "Credits 30% , of the month's Kiro credits used, pace 33 percent, new starts wait" });
    expect(button.getAttribute("title")).toMatch(/ · new starts wait$/);
    fireEvent.click(button);
    const card = screen.getByRole("dialog", { name: "Credits usage limits" });
    expect(within(card).getByText(/^Pace 33%.* · new starts wait$/)).toBeTruthy();
    await expectAccessible(document.body, "LimitGauge");
    cleanup();
    render(<LimitGauge variant="icon" />);
    fireEvent.click(screen.getByRole("button", { name: /^Monthly credits/ }));
    expect(screen.getByText(/^Pace 33%.* · new starts wait$/)).toBeTruthy();
  });

  it("shows a seat with no cap as its credits used, no cap, with no meter, share or pace (AFK-7193)", async () => {
    const open = { ...seat("k2", "Open seat"), week: { ...seat("k2", "Open seat").week!, utilization: 0, uncapped: { used: 32.28 } } };
    status = { limits: [open], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    const button = screen.getByRole("button", { name: "Credits 32.3 credits used , of Kiro credits, no cap" });
    expect(button.textContent).not.toMatch(/%/);
    fireEvent.click(button);
    expect(meterNames()).toEqual([]);
    const card = screen.getByRole("dialog", { name: "Credits usage limits" });
    expect(within(card).getByText("Monthly credits")).toBeTruthy();
    expect(within(card).getByText("32.3 credits used")).toBeTruthy();
    expect(within(card).getByText("No cap on this seat’s credits")).toBeTruthy();
    expect(within(card).getByText(/^Resets /)).toBeTruthy();
    expect(card.textContent).not.toMatch(/%|Nothing starts/);
    await expectAccessible(document.body, "LimitGauge");
    cleanup();
    render(<LimitGauge variant="icon" />);
    expect(screen.getByRole("button", { name: "Monthly credits: 32.3 credits used, no cap" })).toBeTruthy();
  });

  it("is named for its account beside another, and the phone names it when it's the worst", () => {
    const sub = subscription("a1", "Acme");
    const k = { ...seat("k1", "Studio seat"), week: { ...seat("k1", "Studio seat").week!, utilization: 90 } };
    status = { limits: [sub, k], budgets: [] } as Partial<AppStatus>;
    render(<LimitGauge variant="bar" />);
    expect(screen.getByRole("button", { name: /^Studio seat 90% , of the month's Kiro credits used/ })).toBeTruthy();
    cleanup();
    render(<LimitGauge variant="icon" />);
    expect(screen.getByRole("button", { name: /^Studio seat's monthly credits 90 percent used/ })).toBeTruthy();
  });
});
