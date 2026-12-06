import { describe, expect, it } from "vitest";
import { milestoneRow } from "./milestones";
import { waitingForWork } from "./order";

/**
 * Where a milestone's row stands, as the line under its title says it
 * (AFK-13313): Plan's row state, or waiting for work where Plan's page keeps
 * it off, and not placed yet before the order holds a row for it at all.
 */
describe("milestoneRow", () => {
  const row = (state: "placed" | "held" | "iced") => ({ kind: "milestone" as const, state, todoId: "m" });
  const pmOn = waitingForWork(["product_manager"], new Set());
  const pmOff = waitingForWork([], new Set());

  it("reads a row the order doesn't hold yet as not placed", () => {
    expect(milestoneRow(undefined, pmOn)).toBe("not_placed");
  });

  it("reads Plan's row state", () => {
    expect(milestoneRow(row("placed"), pmOn)).toBe("placed");
    expect(milestoneRow(row("iced"), pmOn)).toBe("iced");
    expect(milestoneRow(row("held"), pmOff)).toBe("not_placed");
  });

  it("reads a held row that never held work as waiting only where the product manager is on", () => {
    expect(milestoneRow(row("held"), pmOn)).toBe("waiting");
    expect(milestoneRow(row("held"), waitingForWork(["product_manager"], new Set(["m"])))).toBe("not_placed");
  });
});
