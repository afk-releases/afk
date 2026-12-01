import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveSessionFace } from "./live-session-face";

/**
 * A route's origin and asker are watched once per process (AFK-3100,
 * Verification standard 2.15). The live sessions are one per process, on
 * globalThis, and Next loads `reach-run.ts` once per bundle: ask_questions'
 * routes watch a route's origin and asker, and so do the revive and adoption
 * reclaim. Loading it twice under `vi.resetModules` makes two such copies;
 * a session both watch carries one listener, so its rest settles and
 * releases once. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const route = await import("./reach-run");
  vi.resetModules();
  const reclaim = await import("./reach-run");
  expect(reclaim.reachRun).not.toBe(route.reachRun);
  return { route, reclaim };
}

const session = (id: string) => ({ id, status: "running", emitter: new EventEmitter() }) as unknown as LiveSessionFace;

describe("a route's watchers, across bundles", () => {
  it("puts one listener on an origin and an asker that two copies watch", async () => {
    const { route, reclaim } = await twoCopies();
    const { liveSessions } = await import("./live-sessions");
    const origin = session("origin-watched");
    const asker = session("asker-watched");
    liveSessions.live.set(asker.id, asker);
    try {
      route.reachRun.watchRoute(origin, asker.id);
      reclaim.reachRun.watchRoute(origin, asker.id);
      expect(origin.emitter.listenerCount("event")).toBe(1);
      expect(asker.emitter.listenerCount("event")).toBe(1);
    } finally {
      liveSessions.live.delete(asker.id);
    }
  });
});
