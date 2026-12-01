import { describe, expect, it } from "vitest";
import { afkFaultOf, bareException } from "./journey-faults";

describe("which failed recordings of main are afk's own (AFK-5912)", () => {
  it("is the recorder's exception, a clone afk couldn't make, afk's kit failing to load, and a run lost where it ran", () => {
    expect(afkFaultOf("afk's recorder failed: EXDEV: cross-device link not permitted")).toBe("exception");
    expect(afkFaultOf("afk couldn't clone app to record it")).toBe("clone");
    expect(afkFaultOf("its recording didn't come back from where it ran (it failed):\n[afk] setup:\nError: Cannot find module '/afk-kit/preload.cjs'")).toBe("kit");
    for (const state of ["error", "interrupted", "passed"]) expect(afkFaultOf(`its recording didn't come back from where it ran (it ${state}): lost to the line`)).toBe("lost");
    expect(afkFaultOf("its run came back from its cell without what it read (it passed):\n…")).toBe("lost");
    expect(afkFaultOf("its terminal's output didn't come back from its cell: an afk-cell before AFK-3699 gives its pod no pty")).toBe("lost");
  });

  it("is never the product's own: its test failing or timing out, its setup or a need failing, or its declarations", () => {
    for (const error of [
      "expect(locator).toBeVisible() failed",
      "its recording didn't come back from where it ran (it failed):\n[afk] setup:\nERR_PNPM_OUTDATED_LOCKFILE",
      "its recording didn't come back from where it ran (it timed out):\n…",
      "its slow run never ran the test a guest pays (it skipped):\n…",
      "main's .afk/journeys.yaml at aaaaaaaaaaaa doesn't declare AFK-1",
      null,
    ]) expect(afkFaultOf(error)).toBeNull();
  });

  it("cuts every path, quoted string and name of the product's from an exception's words", () => {
    expect(bareException("afk's recorder failed: EXDEV: cross-device link not permitted, rename '/data/afk/lander/shop/x.mp4' -> '/data/afk/clips/y.mp4'", ["shop"])).toBe(
      "EXDEV: cross-device link not permitted, rename … -> …",
    );
    expect(bareException("afk's recorder failed: ENOENT: no such file, open /data/afk/lander/shop/a for shop's app", ["shop", "app"])).toBe("ENOENT: no such file, open … for …'s …");
  });
});
