import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerReading } from "./store/server-readings";

/**
 * The unclean ends the Admins' Inbox reads are kept once per process
 * (AFK-10712, Verification standard 2.15). Next loads `server-readings.ts`
 * once per bundle: the server readings clock's in instrumentation, which
 * keeps them, and the Inbox route's, which reads them through
 * `unclean-end-words.ts`. Loading it twice under `vi.resetModules` makes
 * those two copies, and what the clock's keeps the route's reads. Its own
 * file, because it resets the module registry.
 */

afterEach(() => {
  delete (globalThis as { __afkUncleanEnds?: unknown }).__afkUncleanEnds;
  vi.resetModules();
});

const T0 = new Date("2026-11-26T10:00:00.000Z");
const found = {
  pod: "afk-hub-x",
  holder: "afk-hub-x/2/b",
  started: T0.toISOString(),
  unclean: { holder: "afk-hub-x/1/a", role: "hub", lastAt: T0.toISOString(), cgBytes: 2 ** 30, cgMax: 2 ** 32, rssBytes: 2 ** 30, leaseFailedAt: null, leaseError: null },
} as ServerReading;

describe("the kept unclean ends, across bundles", () => {
  it("are read by the Inbox's copy as the clock's copy kept them", async () => {
    vi.resetModules();
    const clock = await import("./server-readings");
    vi.resetModules();
    const route = await import("./server-readings");
    expect(route.keepUncleanEnds).not.toBe(clock.keepUncleanEnds);
    await clock.keepUncleanEnds(new Date(T0.getTime() + 60_000), { ends: async () => [found], last: async () => null, heard: async () => false });
    expect(route.uncleanEndsKept()?.ends).toEqual([expect.objectContaining({ pod: "afk-hub-x", holder: "afk-hub-x/1/a", foundAt: T0.toISOString() })]);
    expect(route.uncleanEndsListed(route.uncleanEndsKept(), new Date(T0.getTime() + 60_000))).toBe(true);
  });
});
