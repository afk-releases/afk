import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The calls a lost life had out, across bundles (AFK-14080, Verification
 * standard 2.15). Next loads `lost-calls.ts` once per bundle: the runner mcp
 * route's copy notes a call and seats its tool, while the revive's copy takes
 * the call and a tool's finish reads the seat. Loading it twice under
 * `vi.resetModules` makes those two copies; both read one registry and one
 * seat. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const route = await import("./lost-calls");
  vi.resetModules();
  const revive = await import("./lost-calls");
  expect(revive.takeLostCalls).not.toBe(route.takeLostCalls);
  return { route, revive };
}

describe("a lost life's calls, across bundles", () => {
  it("takes through one copy the call another copy noted and answered", async () => {
    const { route, revive } = await twoCopies();
    const life = { gone: false };
    route.noteCall("s-copies", "c-1", "mcp__harness__read_todo", life);
    route.callAnswered("s-copies", "c-1", { result: { content: [] } }, false);
    life.gone = true;
    expect(revive.takeLostCalls("s-copies", () => {}).finished.map((c) => c.name)).toEqual(["mcp__harness__read_todo"]);
    expect(route.takeLostCalls("s-copies", () => {}).finished).toEqual([]);
  });

  it("reads in one copy the seat another copy set for a gone life", async () => {
    const { route, revive } = await twoCopies();
    const seat = { life: { gone: true }, parked: false };
    expect(await route.inCallSeat(seat, async () => revive.parkOfGoneLife())).toBe(true);
    expect(seat.parked).toBe(true);
  });
});
