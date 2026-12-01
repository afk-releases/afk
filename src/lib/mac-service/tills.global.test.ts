import { afterEach, describe, expect, it, vi } from "vitest";
import type { MacJob } from "./types";

/**
 * A till's stills are one map per process (AFK-3100, Verification standard
 * 2.15). Next loads `tills.ts` once per bundle: the two screenshot routes'
 * copies read a lease's still, and the till tool's, whose `closeTill` gives
 * the lease back, forgets it. Loading it twice under `vi.resetModules` makes
 * two such copies; one copy's still serves the other, and one's close reaches
 * the other. Its own file, because it resets the module registry.
 */
const mac = vi.hoisted(() => ({ asks: 0 }));

vi.mock("./coordinator", () => ({
  askMac: async () => {
    mac.asks++;
    return { png: Buffer.from(`still ${mac.asks}`).toString("base64"), at: "2026-11-22T22:00:00Z", via: "test" };
  },
  stopJob: async () => undefined,
  submit: async () => {
    throw new Error("no submit in this test");
  },
}));

const lease = { id: "lease-1", kind: "till", state: "leased", macId: "mac-1", sessionId: "session-1", needs: { till: "Shop till" } } as unknown as MacJob;

// Whose the till is (AFK-4143) is device-clients.ts's own suite's: here every till serves.
vi.mock("./device-clients", () => ({ assertLeaseServed: async () => {}, poolForSession: async (macs: unknown) => macs }));

vi.mock("../store/bound/macs", () => ({
  getMac: async () => ({ id: "mac-1", name: "Mac", network: [{ kind: "till", name: "Shop till", id: "device-1" }] }),
  listMacs: async () => [],
  macJobsOfSession: async () => [lease],
}));

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const route = await import("./tills");
  vi.resetModules();
  const tool = await import("./tills");
  expect(tool.closeTill).not.toBe(route.closeTill);
  return { route, tool };
}

describe("a till's stills, across bundles", () => {
  it("serves one copy's still to the other, and forgets it in both at one copy's close", async () => {
    const { route, tool } = await twoCopies();
    const first = await route.tillStill(lease);
    expect(mac.asks).toBe(1);
    // The other copy, moments later, shares it and asks the Mac for nothing.
    expect((await tool.tillStill(lease)).png.equals(first.png)).toBe(true);
    expect(mac.asks).toBe(1);
    // The tool's close forgets it, so the route's next look takes a new one.
    expect(await tool.closeTill("session-1")).toEqual(["Shop till"]);
    const next = await route.tillStill(lease);
    expect(mac.asks).toBe(2);
    expect(next.png.equals(first.png)).toBe(false);
  });
});
