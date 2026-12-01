import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A gateway slot's claim is one per process (AFK-9370, Verification standard
 * 2.15): the egress sweep's clock and the tools that lease run in different
 * bundles, each with its own copy of `written.ts`. Loading it twice under
 * `vi.resetModules` makes two copies, and a claim one holds keeps the other
 * waiting. Its own file, because it resets the module registry.
 */

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const sweep = await import("./written");
  vi.resetModules();
  const tool = await import("./written");
  expect(tool.holdingSlots).not.toBe(sweep.holdingSlots);
  return { sweep, tool };
}

describe("a gateway slot's claim, across bundles", () => {
  it("holds a writer in one copy off while a clear in the other holds the slot", async () => {
    const { sweep, tool } = await twoCopies();
    const slot = { client: `c-${Math.random().toString(36).slice(2, 8)}`, path: "board/clients/c/slot" };
    const steps: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const clearing = sweep.holdingSlots([slot], async () => {
      steps.push("clear starts");
      await gate;
      steps.push("clear ends");
    });
    await new Promise((r) => setTimeout(r, 5));
    const writing = tool.holdingSlots([slot], async () => {
      steps.push("write");
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(steps).toEqual(["clear starts"]);
    release();
    await Promise.all([clearing, writing]);
    expect(steps).toEqual(["clear starts", "clear ends", "write"]);
  });
});
