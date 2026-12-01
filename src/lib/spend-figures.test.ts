import { describe, expect, it } from "vitest";
import type { SpendProductRow } from "./domain/chrome-status";
import { collapseProducts, formatSpendUsd, parseDayKey, segmentWidths } from "./spend-figures";

const row = (name: string, todos: number, explorations = 0): SpendProductRow => ({
  productId: name,
  name,
  sessions: 2,
  usd: todos + explorations,
  kinds: { todos, explorations, other: 0 },
});

describe("formatSpendUsd", () => {
  it("drops the cents on a headline and keeps them on a row", () => {
    expect(formatSpendUsd(3078.8, "whole")).toBe("$3,079");
    expect(formatSpendUsd(101.428)).toBe("$101.43");
    // A headline under $10 keeps its cents, so 37 cents never reads as $0.
    expect(formatSpendUsd(0.37, "whole")).toBe("$0.37");
    expect(formatSpendUsd(0, "whole")).toBe("$0");
  });
});

describe("parseDayKey", () => {
  it("is the local date, not the UTC one", () => {
    const d = parseDayKey("2026-09-14");
    expect([d.getFullYear(), d.getMonth(), d.getDate()]).toEqual([2026, 8, 14]);
  });
});

describe("segmentWidths", () => {
  it("measures each part against the scale", () => {
    const w = segmentWidths({ todos: 60, explorations: 30, other: 0 }, 100);
    expect(w).toEqual({ todos: 60, explorations: 30, other: 0 });
  });

  it("squeezes a bar that would overflow its track, keeping the mix", () => {
    const w = segmentWidths({ todos: 80, explorations: 40, other: 0 }, 100);
    expect(w.todos + w.explorations + w.other).toBeCloseTo(100);
    expect(w.todos / w.explorations).toBeCloseTo(2);
  });

  it("draws nothing against a scale of nothing", () => {
    expect(segmentWidths({ todos: 5, explorations: 0, other: 0 }, 0).todos).toBe(0);
  });
});

describe("collapseProducts", () => {
  it("leaves a short list alone, and does not fold a single product into 'others'", () => {
    const rows = [row("a", 5), row("b", 4), row("c", 3)];
    expect(collapseProducts(rows, 2)).toEqual({ shown: rows, others: null });
  });

  it("folds the tail into one row that keeps its mix", () => {
    const rows = [row("a", 9), row("b", 8), row("c", 4, 1), row("d", 2, 1), row("e", 1)];
    const { shown, others } = collapseProducts(rows, 2);
    expect(shown.map((r) => r.name)).toEqual(["a", "b"]);
    expect(others).toMatchObject({ name: "3 others", sessions: 6, usd: 9 });
    expect(others?.kinds).toEqual({ todos: 7, explorations: 2, other: 0 });
  });
});
