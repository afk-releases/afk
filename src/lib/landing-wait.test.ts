import { describe, expect, it } from "vitest";
import { landingEnd } from "./landing-wait";

/**
 * A landing as a Do's wait reads it (AFK-2290): in flight while queued or
 * running, and ended at every other state. A row recorded with
 * integration's restart, before AFK-10549 took the restart out, ended at
 * its push like any other (rule 2.4: an old row acts on what it stored).
 */
describe("where a landing stands for its Do's wait", () => {
  it("is in flight while queued or running", () => {
    for (const state of ["queued", "running"] as const) expect(landingEnd({ state, landedSha: null })).toEqual({ kind: "in_flight" });
  });

  it("ended landed at its push, a stored restart of any end included", () => {
    expect(landingEnd({ state: "landed", landedSha: "abc1234" })).toEqual({ kind: "ended", outcome: "landed", landed: "abc1234" });
    for (const state of ["restarting", "restarted", "held", "failed"]) {
      const old = { state: "landed" as const, landedSha: "abc1234", result: { restart: { state, endedAt: "2026-11-20T10:00:00.000Z" } } };
      expect(landingEnd(old)).toEqual({ kind: "ended", outcome: "landed", landed: "abc1234" });
    }
  });

  it("ended as itself otherwise, carrying main's commit only where main already had it", () => {
    expect(landingEnd({ state: "nothing", landedSha: "def5678" })).toEqual({ kind: "ended", outcome: "nothing", landed: "def5678" });
    expect(landingEnd({ state: "conflict", landedSha: null })).toEqual({ kind: "ended", outcome: "conflict", landed: null });
  });
});
