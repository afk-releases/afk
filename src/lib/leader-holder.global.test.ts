import { afterEach, describe, expect, it, vi } from "vitest";
import { HOLDER, leaseOn } from "./leader-holder";

/**
 * This process's holder (AFK-13186): instrumentation's copy of
 * `leader-holder.ts` names it on the lease, the server's readings and the
 * calls it hands over, and the routes' copy on the calls they start, so the
 * two must draw one name. Its own file, because it resets the module
 * registry.
 */

afterEach(() => {
  vi.resetModules();
});

describe("the holder", () => {
  it("is one name across every bundle's copy of leader-holder", async () => {
    vi.resetModules();
    const route = await import("./leader-holder");
    expect(route.leaseOn).not.toBe(leaseOn);
    expect(route.HOLDER).toBe(HOLDER);
    expect(HOLDER).toMatch(new RegExp(`/${process.pid}/[0-9a-f]{8}$`));
  });
});
