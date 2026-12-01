import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeferredQuestion } from "./domain/cards";
import type { Delivery } from "./domain/declared-tools";

/**
 * The items afk's promotion tick left to their sessions are one set per
 * process (AFK-12333, Verification standard 2.15). Next loads
 * `afk-call-answers.ts` once per bundle; loading it twice under
 * `vi.resetModules` makes two copies, and an item the clock's copy left is
 * told as today by the answer route's copy too. Its own file, because it
 * resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

const q = {
  id: "item-global",
  answeredAt: new Date().toISOString(),
  cardUsedAt: null,
  cardClaim: null,
} as unknown as DeferredQuestion;
const standing = { made: null, put: { state: "evaluated" } as Delivery, fresh: null };

describe("the items afk left to their sessions, across bundles", () => {
  it("are one set, whichever copy reads it", async () => {
    vi.resetModules();
    const clock = await import("./afk-call-answers");
    vi.resetModules();
    const route = await import("./afk-call-answers");
    expect(route.afkCallTelling).not.toBe(clock.afkCallTelling);
    expect(route.afkCallTelling(q, standing, Date.now())).toEqual({ tell: "wait" });
    expect(clock.leaveToSession(q.id)).toBe(true);
    expect(route.afkCallTelling(q, standing, Date.now())).toEqual({ tell: "today" });
    expect(route.leaveToSession(q.id)).toBe(false);
    route.forgetAfkCallsLeft();
  });
});
