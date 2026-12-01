import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A session's disk filling is one per process (AFK-9717, Verification
 * standard 2.15). The runner's report reaches `noteDisk` in the usage route's
 * bundle, while the session's end reads it with `diskFullAtEnd` in the
 * instrumentation's, where the session manager runs. Loading the module twice
 * under `vi.resetModules` makes those two copies, and the second reads what
 * the first kept. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

const GiB = 1024 ** 3;
const world = { lastDiskEvent: async () => null, record: async () => {}, tell: async () => true, move: async () => false };

describe("a session's disk filling, across bundles", () => {
  it("is read at the session's end in one copy from the report the other copy kept", async () => {
    vi.resetModules();
    const route = await import("./disk-full");
    vi.resetModules();
    const manager = await import("./disk-full");
    expect(manager.noteDisk).not.toBe(route.noteDisk);
    const at = Date.now();
    await route.noteDisk("s-across", "r1", { sizeBytes: 16 * GiB, freeBytes: 0.1 * GiB, files: 1_048_576, freeFiles: 1_000_000, parts: { tmp: { bytes: 12 * GiB, files: 10 } } }, at, world);
    expect(manager.diskFullAtEnd("s-across", at + 1000)).toEqual({ frees: true, holds: "/tmp 12.0 GiB", moved: false });
    // And a filling one copy kept is the other's too, so its next reading tells nothing again.
    expect(await manager.noteDisk("s-across", "r1", { sizeBytes: 16 * GiB, freeBytes: 0.1 * GiB, files: 1_048_576, freeFiles: 1_000_000 }, at + 60_000, world)).toBeNull();
    manager.forgetDisks();
  });
});
