import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The server's two attachment slots are one count however many bundles load
 * `read.ts` (AFK-10338, Verification standard 2.15): loaded twice under
 * `vi.resetModules`, a slot one copy takes is taken for the other. Its own
 * file, because it resets the module registry.
 */

afterEach(() => {
  vi.resetModules();
});

describe("the attachment slots, across bundles", () => {
  it("are shared by every copy of the module", async () => {
    vi.resetModules();
    const one = await import("./read");
    vi.resetModules();
    const two = await import("./read");
    expect(two.inSlot).not.toBe(one.inSlot);
    let free!: () => void;
    const hold = new Promise<void>((r) => (free = r));
    const a = one.inSlot(() => hold);
    const b = two.inSlot(() => hold);
    expect(one.slotsNow()).toEqual({ busy: 2, waiting: 0 });
    await expect(two.inSlot(async () => "never", 20)).rejects.toThrow(two.SLOTS_BUSY);
    free();
    await Promise.all([a, b]);
    expect(two.slotsNow()).toEqual({ busy: 0, waiting: 0 });
  });
});
