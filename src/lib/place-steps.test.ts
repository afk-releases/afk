import { describe, expect, it } from "vitest";
import { readyPlan } from "./place-steps";
import type { ListedTodo, TodoNeed, TodoPlacing } from "./domain/todos";

const ICED = "2026-09-10T00:00:00.000Z";

/** A todo and its placing, as a pane reads them: `readyAt` says it is in its product's order (AFK-1184). */
function row(id: string, { readyAt = null, createdAt = "2026-01-01T00:00:00.000Z" }: { readyAt?: string | null; createdAt?: string } = {}) {
  return {
    todo: { id, ref: id.toUpperCase(), state: "open", icedAt: null, surfacesOn: null, createdAt, kind: null, hold: null } as unknown as ListedTodo,
    placing: {
      row: { key: `todo:${id}`, name: id, state: readyAt ? "placed" : "held", place: null },
      queued: readyAt !== null,
      stopped: false,
      stalled: false,
    },
  };
}

describe("readyPlan", () => {
  const need = (id: string, why?: "iced"): TodoNeed & { why?: "iced" } => ({
    id,
    ref: id.toUpperCase(),
    title: id,
    state: "open",
    outcome: null,
    productId: "p1",
    productName: "p1",
    ...(why ? { why } : {}),
  });
  // A pane's reading, whole: what an epic's Place reads.
  const withReading = (r: ReturnType<typeof row>, marks: TodoNeed[], blockedBy: (TodoNeed & { why: "iced" })[] = []) => ({
    todo: r.todo,
    placing: { ...r.placing, marks, blockedBy, stalled: false } as TodoPlacing,
  });

  it("marks each row once, oldest filed first, naming only what no earlier step marked", () => {
    const a = withReading(row("a", { createdAt: "2026-01-01T00:00:00.000Z" }), [need("b"), need("n1")]);
    const b = withReading(row("b", { createdAt: "2026-01-02T00:00:00.000Z" }), [need("n1")]);
    const c = withReading(row("c", { createdAt: "2026-01-03T00:00:00.000Z" }), [need("n1"), need("n2")]);
    const plan = readyPlan([c, b, a]);
    expect(plan.steps.map((s) => [s.todo.id, s.with])).toEqual([
      ["a", ["B", "N1"]],
      ["c", ["N2"]],
    ]);
    expect(plan.extra.map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(plan.blockedBy).toEqual([]);
  });

  it("skips a row already in the order, and gathers every blocker", () => {
    const on = withReading(row("on", { createdAt: "2026-01-01T00:00:00.000Z", readyAt: ICED }), [], [{ ...need("i", "iced"), why: "iced" }]);
    const off = withReading(row("off", { createdAt: "2026-01-02T00:00:00.000Z" }), []);
    const plan = readyPlan([on, off]);
    expect(plan.steps.map((s) => s.todo.id)).toEqual(["off"]);
    expect(plan.blockedBy.map((b) => b.id)).toEqual(["i"]);
  });
});
