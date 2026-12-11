import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "./domain/chrome-status";

/**
 * The stored events' listeners are one table per process (AFK-13835,
 * Verification standard 2.15). Next loads `stored-events.ts` once per
 * bundle: the owner routes' copy tells, the stream route's listens. Loading
 * it twice under `vi.resetModules` makes those two copies, and what one
 * tells reaches what the other heard. Its own file, because it resets the
 * module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("an event written to the store alone, across bundles", () => {
  it("reaches a stream that listened through another copy of the module", async () => {
    vi.resetModules();
    const stream = await import("./stored-events");
    vi.resetModules();
    const route = await import("./stored-events");
    expect(route.tellStored).not.toBe(stream.tellStored);
    const heard: string[] = [];
    const stop = stream.onStoredEvent("s1", (e) => heard.push(e.type));
    const event: SessionEvent = { seq: 1, sessionId: "s1", type: "owner_changed", payload: {}, createdAt: "2026-12-11T10:00:00.000Z" };
    route.tellStored(event);
    stop();
    expect(heard).toEqual(["owner_changed"]);
  });
});
