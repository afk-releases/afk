import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fitOnPlan, onExplorations, onPlan, planFloor, planTitleCell, prefixOf, readGrid, SIDEBAR_PX, textWidth, WINDOWS } from "./title-cut";
import { PLAN_GRID } from "./title-rows";

const LONG = "AFK-1353 changed what the title fields say they're for, and the weekly median drifted back up by November";
const SHORT = "Titles show as Plan cuts them";
const todo = { kind: "todo", ref: "AFK-5950" } as const;

describe("a title as Plan's row cuts it (AFK-5950)", () => {
  it("reads Plan's own grid, wide from the container its @min names", () => {
    const g = readGrid();
    expect(g.wideFrom).toBe(1168);
    expect(g.wide.columns).toHaveLength(7);
    expect(g.wide.gap).toBe(12);
    expect(g.wide.padding).toBe(22);
    expect(planTitleCell(1920)).toBeGreaterThan(planTitleCell(1440));
  });

  it("caps the item at 600px at a desk, and leaves it about today's room on a laptop (AFK-6113)", () => {
    expect(planTitleCell(1920)).toBe(600);
    expect(planTitleCell(2160)).toBe(600);
    // 1184px of page: 22px padding, six 12px gaps, 360px of fixed columns and the chart's least 355px.
    expect(planTitleCell(1440)).toBe(1184 - 22 - 72 - 360 - 355);
    expect(planTitleCell(1440)).toBeGreaterThanOrEqual(374);
    // Below a 1168px page the chart yields to 260px (AFK-6342): 340px of fixed columns, then the item.
    expect(planTitleCell(1280)).toBe(1024 - 22 - 72 - 340 - 260);
    // Under 290px the item keeps its floor (AFK-14029), and the page draws the phone's list instead.
    expect(planTitleCell(1216)).toBe(290);
  });

  it("floors the desk grid at its tracks' least, its gaps and its padding (AFK-14029)", () => {
    // 600px of tracks (the item's 290px among them), six 12px gaps and 22px of padding.
    expect(planFloor()).toBe(290 + 14 + 18 + 200 + 84 + 260 + 24 + 72 + 22);
    expect(planFloor(PLAN_GRID.replaceAll("minmax(290px,600px)", "minmax(300px,600px)"))).toBe(planFloor() + 10);
  });

  it("refuses a column it can't read", () => {
    expect(() => planTitleCell(1920, PLAN_GRID.replaceAll("_84px_", "_auto_"))).toThrow(/isn't px, fr or a minmax/);
  });

  it("shows a short todo whole at both widths, and cuts a long one with … on a laptop, sooner than at a desk", () => {
    expect(onPlan(SHORT, todo)).toEqual({ [WINDOWS[0].key]: "shows whole", [WINDOWS[1].key]: "shows whole" });
    const cut = onPlan(LONG, todo);
    const laptop = cut[WINDOWS[1].key];
    expect(cut[WINDOWS[0].key] === "shows whole" || cut[WINDOWS[0].key].length > laptop.length).toBe(true);
    expect(laptop.endsWith("…")).toBe(true);
    expect(LONG.startsWith(laptop.slice(0, -1))).toBe(true);
  });

  it("wraps a 75-character headline to a second line on a laptop rather than cutting it (AFK-5951)", () => {
    const median = "Plan's rows cut a short headline on a laptop, and the chart keeps its space";
    expect([...median]).toHaveLength(75);
    const whole = { [WINDOWS[0].key]: "shows whole", [WINDOWS[1].key]: "shows whole" };
    expect(onPlan(median, todo)).toEqual(whole);
    expect(onPlan(median, { kind: "epic", pill: "Agent voice" })).toEqual(whole);
    expect(onPlan(median, { kind: "milestone", ref: "AFK-5951" })).toEqual(whole);
  });

  it("shows two lines' worth before it cuts, not one", () => {
    // A todo's sub-row leads its title with 30px, its mark, its ref and two 8px gaps.
    const oneLine = planTitleCell(1440) - (30 + 18 + 8 + "AFK-5950".length * 7.2 + 8);
    const laptop = onPlan(LONG, todo)[WINDOWS[1].key];
    expect(textWidth(laptop, 12)).toBeGreaterThan(1.5 * oneLine);
  });

  it("cuts an epic's title after its pill, in the item's larger text", () => {
    const epic = onPlan(LONG, { kind: "epic", pill: "Agent voice" });
    expect(epic[WINDOWS[1].key].endsWith("…")).toBe(true);
    expect(epic[WINDOWS[1].key].length).toBeLessThan(onPlan(LONG, todo)[WINDOWS[1].key].length);
  });

  it("moves when Plan's grid does", () => {
    const wider = PLAN_GRID.replaceAll("_minmax(355px,1fr)_24px]", "_minmax(455px,1fr)_24px]");
    expect(onPlan(LONG, todo, wider)[WINDOWS[1].key].length).toBeLessThan(onPlan(LONG, todo)[WINDOWS[1].key].length);
  });

  it("serves no count: every answer is the title, cut, or that it shows whole", () => {
    for (const t of [SHORT, LONG]) {
      for (const said of [...Object.values(onPlan(t, todo)), ...Object.values(onExplorations(t))]) {
        expect(said === "shows whole" || (said.endsWith("…") && t.startsWith(said.slice(0, 20)))).toBe(true);
      }
    }
  });

  it("measures in Geist: a wide letter is wider than a narrow one", () => {
    expect(textWidth("m", 14)).toBeGreaterThan(textWidth("i", 14));
    expect(textWidth("ab", 12)).toBeCloseTo(textWidth("a", 12) + textWidth("b", 12));
  });

  it("takes the sidebar's width from the sidebar, and PlanView draws the grid it reads", () => {
    const sidebar = readFileSync(new URL("../components/ui/sidebar.tsx", import.meta.url), "utf8");
    expect(/const SIDEBAR_WIDTH = "(\d+)rem"/.exec(sidebar)?.[1]).toBe(String(SIDEBAR_PX / 16));
    const plan = readFileSync(new URL("../components/PlanPieces.tsx", import.meta.url), "utf8");
    expect(plan).toContain("const GRID = PLAN_GRID;");
    expect(plan).not.toMatch(/grid-cols-\[14px_18px/);
    // PlanView.tsx takes GRID from PlanPieces.tsx (AFK-5965), and draws no grid of its own either.
    expect(readFileSync(new URL("../components/PlanView.tsx", import.meta.url), "utf8")).not.toMatch(/grid-cols-\[14px_18px/);
  });
});

describe("an exploration's name as the Explorations list shows it", () => {
  it("shows a short name whole and clamps a long one at its second line", () => {
    expect(onExplorations(SHORT)).toEqual({ "the list at its default width": "shows whole" });
    const long = `${LONG}, and then some more words besides that run on and on`;
    const shown = onExplorations(long)["the list at its default width"];
    expect(shown.endsWith("…")).toBe(true);
    expect(long.startsWith(shown.slice(0, -1).trimEnd())).toBe(true);
  });

  it("wraps a word too long for a line inside itself", () => {
    expect(onExplorations("x".repeat(120))["the list at its default width"].endsWith("…")).toBe(true);
    expect(onExplorations("x".repeat(40))["the list at its default width"]).toBe("shows whole");
  });
});

describe("a title afk's own parts build, fitted to Plan's row (AFK-11295)", () => {
  const desk = (title: string) => onPlan(title, { kind: "todo", ref: "AFK-99999" })[WINDOWS[0].key];

  it("keeps a title whole where the row at a desk shows it whole", () => {
    expect(fitOnPlan("Fix “", "A guest pays", "” failing its round on stg", "AFK")).toBe("Fix “A guest pays” failing its round on stg");
  });

  it("cuts only the varying part, at a word, keeping the verb before it and the words after it whole", () => {
    const fitted = fitOnPlan("Fix “", "a guest pays by card ".repeat(20), "” failing its round on stg", "AFK");
    expect(fitted).toMatch(/^Fix “a guest pays by card .*(?:a|guest|pays|by|card)…” failing its round on stg$/);
    expect(desk(fitted)).toBe("shows whole");
  });

  it("cuts inside a word only where the part's first word alone doesn't fit", () => {
    const fitted = fitOnPlan("Fix “", "x".repeat(400), "”", "AFK");
    expect(fitted).toMatch(/^Fix “x+…”$/);
    expect(desk(fitted)).toBe("shows whole");
  });

  it("reads a minted ref's prefix", () => {
    expect(prefixOf("AFK-123")).toBe("AFK");
    expect(prefixOf("DS-7")).toBe("DS");
  });
});
