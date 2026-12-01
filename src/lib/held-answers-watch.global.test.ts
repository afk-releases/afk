import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveSessionFace } from "./live-session-face";

/**
 * A role holding answers is watched once per process (AFK-3100,
 * Verification standard 2.15). The live sessions are one per process, on
 * globalThis, and Next loads `held-answers.ts` once per bundle: the routes
 * that deliver held answers and the park sweep's clock watch the role, and
 * the ready sweep's `offOldAccount` (`session-accounts.ts`) takes the
 * watcher off as it moves the role to another account. Loading it twice
 * under `vi.resetModules` makes two such copies; a role both watch carries
 * one listener, and each copy finds it to take off. Its own file, because it
 * resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const route = await import("./held-answers");
  vi.resetModules();
  const sweep = await import("./held-answers");
  expect(sweep.heldAnswers).not.toBe(route.heldAnswers);
  return { route, sweep };
}

describe("a role holding answers, across bundles", () => {
  it("carries one listener that both copies watch, and each copy finds", async () => {
    const { route, sweep } = await twoCopies();
    const role = { id: "role-held", status: "running", emitter: new EventEmitter() } as unknown as LiveSessionFace;
    route.heldAnswers.watchHeld(role);
    sweep.heldAnswers.watchHeld(role);
    expect(role.emitter.listenerCount("event")).toBe(1);
    expect(sweep.watchedHolders.get(role)).toBe(route.watchedHolders.get(role));
    expect(sweep.watchedHolders.get(role)).toBeDefined();
  });
});
