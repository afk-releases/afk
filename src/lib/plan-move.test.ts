import { describe, expect, it } from "vitest";
import type { PlanPayload, PlanRow } from "./plan-rows";
import { projectMove } from "./plan-move";

/**
 * A move on Plan as the page shows it before the answer (AFK-1597): the rows
 * go where the route will put them, sorted as `readOrders` sorts each section.
 */
function row(key: string, state: PlanRow["state"], since: string): PlanRow {
  return { key, state, since } as unknown as PlanRow;
}

function page(rows: PlanRow[]): PlanPayload {
  return { upkeep: { share: 20 }, rows } as unknown as PlanPayload;
}

const board = () =>
  page([
    row("a", "placed", "2026-10-01"),
    row("b", "placed", "2026-10-02"),
    row("c", "placed", "2026-10-03"),
    row("h1", "held", "2026-10-09"),
    row("h2", "held", "2026-10-05"),
    row("i1", "iced", "2026-09-01"),
  ]);

const shape = (data: PlanPayload) => data.rows.map((r) => `${r.key}:${r.state}`);

describe("projectMove", () => {
  it("moves a placed row ahead of another, to the top or the end", () => {
    expect(shape(projectMove(board(), { place: ["c"], before: "a" }).data).slice(0, 3)).toEqual(["c:placed", "a:placed", "b:placed"]);
    expect(shape(projectMove(board(), { place: ["b"], before: "top" }).data).slice(0, 3)).toEqual(["b:placed", "a:placed", "c:placed"]);
    expect(shape(projectMove(board(), { place: ["a"] }).data).slice(0, 3)).toEqual(["b:placed", "c:placed", "a:placed"]);
    // Ahead of itself is the end, as the route has it.
    expect(shape(projectMove(board(), { place: "a", before: "a" }).data).slice(0, 3)).toEqual(["b:placed", "c:placed", "a:placed"]);
  });

  it("places held rows as a block in the order given, and says which rows move", () => {
    const pending = projectMove(board(), { place: ["h2", "h1"], before: "b" });
    expect(shape(pending.data)).toEqual(["a:placed", "h2:placed", "h1:placed", "b:placed", "c:placed", "i1:iced"]);
    expect(pending).toMatchObject({ moving: ["h2", "h1"], word: "Moving…" });
  });

  it("sends rows back to Not placed yet newest first, and ices them oldest first", () => {
    expect(shape(projectMove(board(), { unplace: ["c", "a"] }).data)).toEqual(["b:placed", "h1:held", "h2:held", "c:held", "a:held", "i1:iced"]);
    expect(shape(projectMove(board(), { ice: ["h1"], on: true }).data).slice(-2)).toEqual(["i1:iced", "h1:iced"]);
  });

  it("leaves a thawing row in Iced, reading Thawing…, and a share changes only the share", () => {
    const thaw = projectMove(board(), { ice: ["i1"], on: false });
    expect(shape(thaw.data)).toEqual(shape(board()));
    expect(thaw).toMatchObject({ moving: ["i1"], word: "Thawing…" });
    const share = projectMove(board(), { share: 35 });
    expect(share.data.upkeep.share).toBe(35);
    expect(share.moving).toEqual([]);
  });
});
