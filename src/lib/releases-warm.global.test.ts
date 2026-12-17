import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Releases read ahead once a process (AFK-13204, Verification standard
 * 2.15). Next loads `releases-warm.ts` once per bundle it is imported into,
 * and a leader's warm-up and its standby's pre-warm each import it; both
 * copies read one record of the warm, so the second reads nothing again.
 * Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("Releases read ahead, across bundles", () => {
  it("is read once, whichever copy asks", async () => {
    vi.resetModules();
    const standby = await import("./releases-warm");
    vi.resetModules();
    const leader = await import("./releases-warm");
    expect(leader.warmKeptOnce).not.toBe(standby.warmKeptOnce);
    standby.forgetKeptWarm();
    const read: string[] = [];
    const world = { what: "Releases", products: async () => ["p1"], read: async (id: string) => void read.push(id), now: () => 0, log: () => {} };
    await standby.warmKeptOnce(world);
    await leader.warmKeptOnce(world);
    expect(read).toEqual(["p1"]);
    standby.forgetKeptWarm();
  });
});
