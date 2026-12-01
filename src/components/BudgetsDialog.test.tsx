// @vitest-environment jsdom

import { act as actOn, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetPeriodStatus } from "@/lib/domain/chrome-status";
import type { AccountWithClients } from "@/lib/domain/clients";
import { expectAccessible } from "./test-a11y";

function period(p: BudgetPeriodStatus["period"], budgetUsd: number | null, spentUsd: number, resets: string, label = ""): BudgetPeriodStatus {
  return { period: p, budgetUsd, spentUsd, guessedUsd: p === "monthly" ? 4.2 : 0, startsAt: "2026-10-01T00:00:00.000Z", resetsAt: "2026-11-01T00:00:00.000Z", resets, label, reached: false };
}

const OK = { ok: true, status: 200, data: { accounts: [] } } as { ok: boolean; status: number; data: unknown; line?: string };
/** What afk answers a save; a test sets a failure. */
let answer = OK;
vi.mock("@/lib/client-data", () => ({
  mutate: async () => {
    await held;
    return answer;
  },
}));

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => ({
    budgets: [
      {
        accountId: "a1",
        periods: [period("daily", 50, 42, "at 00:00"), period("weekly", null, 120, "Mon 24 Nov"), period("monthly", 1000, 410, "1 Nov", "October")],
      },
    ],
  }),
}));

const { default: BudgetsDialog } = await import("./BudgetsDialog");

afterEach(() => {
  cleanup();
  held = null;
  answer = OK;
  vi.restoreAllMocks();
});

const account: AccountWithClients = {
  id: "a1",
  name: "Fixture API",
  provider: "anthropic",
  tokenPath: "",
  providerSettings: {},
  modelMap: {},
  isDefault: false,
  tokenRefusedAt: null,
  holder: null,
  budgets: { daily: 50, weekly: null, monthly: 1000 },
  providerStop: null,
  clients: [{ id: "c1", name: "Acme", slug: "acme" }],
  products: [],
  inheriting: [],
} as unknown as AccountWithClients;

describe("An account's budgets", () => {
  it("reads as accessible to axe, open with each period's spend (Q8)", async () => {
    render(<BudgetsDialog account={account} onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Budgets for Fixture API" })).toBeTruthy();
    expect(screen.getByLabelText("Daily")).toBeTruthy();
    expect(screen.getByText(/of this month was priced at a guessed rate/)).toBeTruthy();
    await expectAccessible(document.body, "BudgetsDialog");
  });
});

// AFK-10591. Save turns to Saving… while its write is out, locked but keeping
// focus, as the UX standard's *A press says what it is doing until afk answers* has it.
describe("An account's budgets while its write is out (AFK-10591)", () => {
  it("reads Saving… on Save", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    render(<BudgetsDialog account={account} onClose={() => {}} onSaved={() => {}} />);
    const button = screen.getByRole("button", { name: "Save" });
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await actOn(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe("Saving…");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, "BudgetsDialog Saving…");
    await actOn(async () => answer());
  });
});

// AFK-11246: a save afk never got reads in the dialog, as role="alert", and the dialog stays.
describe("An account's budgets whose save failed (AFK-11246)", () => {
  it("reads the failure in the dialog, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    answer = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const saved = vi.fn();
    render(<BudgetsDialog account={account} onClose={() => {}} onSaved={saved} />);
    await actOn(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(saved).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });
});
