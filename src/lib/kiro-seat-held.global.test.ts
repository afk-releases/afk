import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The seat IDs held per Kiro account are one per process (AFK-8555,
 * Verification standard 2.15): the sweep's credits reading and Check write
 * them, and a spawn's `providerModelId` and the models routes read them, each
 * from its own bundle. Loading the module twice under `vi.resetModules` makes
 * two such copies, and both read one value. Its own file, because it resets
 * the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("the held seat IDs", () => {
  it("are one value across two copies of the module", async () => {
    const first = await import("./kiro-seat-held");
    first.holdSeatIds("kiro-global", ["claude-opus-5.5", "claude-sonnet-5.5"]);
    vi.resetModules();
    const second = await import("./kiro-seat-held");
    expect(second).not.toBe(first);
    expect(second.heldSeatIds("kiro-global")).toEqual(["claude-opus-5.5", "claude-sonnet-5.5"]);
    expect(second.seatIdsOf({ id: "kiro-global", providerSettings: {} })).toEqual(["claude-opus-5.5", "claude-sonnet-5.5"]);
  });
});
