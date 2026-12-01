import type { AccountBudgets } from "./domain/clients";
import { BUDGET_PERIODS } from "./budget-periods";

/**
 * A paid account's budgets as the Budgets dialog sends them (AFK-840): each
 * of daily, weekly and monthly a number of dollars, or null (or absent, or
 * an empty string) for none. Zero is a budget, and holds the account at
 * once. Cents are kept; anything else is refused with what was wrong.
 */
export function readBudgets(raw: unknown): { budgets: AccountBudgets } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Send budgets as daily, weekly and monthly." };
  const given = raw as Record<string, unknown>;
  const budgets: AccountBudgets = { daily: null, weekly: null, monthly: null };
  for (const period of BUDGET_PERIODS) {
    const v = given[period];
    if (v === null || v === undefined || v === "") continue;
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim().replace(/^\$/, "")) : NaN;
    if (!Number.isFinite(n) || n < 0) return { error: `The ${period} budget must be an amount in dollars, or empty for none.` };
    budgets[period] = Math.round(n * 100) / 100;
  }
  return { budgets };
}
