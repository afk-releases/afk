import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COOLDOWN_MS, changeCount, liveCounter, liveListenerCount, nudge, onNudge } from "./live";

/**
 * The shape of the nudge: instant when it matters, coarse when it would
 * otherwise cost more than the polling it replaced.
 *
 * The hub lives on `globalThis` so it survives hot reload, which means it
 * also survives between tests — hence the reset below.
 */

beforeEach(() => {
  vi.useFakeTimers();
  delete (globalThis as unknown as { __afkLiveHub?: unknown }).__afkLiveHub;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a nudge", () => {
  it("goes out at once, so a closing todo lands on an idle board now", () => {
    const seen: number[] = [];
    onNudge((n) => seen.push(n));
    nudge();
    expect(seen).toEqual([1]);
  });

  it("carries a counter that only ever climbs", () => {
    const seen: number[] = [];
    onNudge((n) => seen.push(n));
    nudge();
    vi.advanceTimersByTime(COOLDOWN_MS);
    nudge();
    vi.advanceTimersByTime(COOLDOWN_MS);
    expect(seen).toEqual([1, 2]);
    expect(liveCounter()).toBe(2);
  });

  it("reaches every listener", () => {
    let a = 0;
    let b = 0;
    onNudge(() => a++);
    onNudge(() => b++);
    nudge();
    expect([a, b]).toEqual([1, 1]);
  });

  it("stops reaching one that has gone", () => {
    let seen = 0;
    const stop = onNudge(() => seen++);
    stop();
    nudge();
    expect(seen).toBe(0);
    expect(liveListenerCount()).toBe(0);
  });

  it("survives a listener that throws, because one dying socket is not the rest's problem", () => {
    let seen = 0;
    onNudge(() => {
      throw new Error("socket closed under us");
    });
    onNudge(() => seen++);
    expect(() => nudge()).not.toThrow();
    expect(seen).toBe(1);
  });
});

describe("the cooldown", () => {
  it("collapses a burst into one more broadcast, not one per write", () => {
    let seen = 0;
    onNudge(() => seen++);
    // A session writing a transcript: many writes inside one second.
    for (let i = 0; i < 50; i++) nudge();
    expect(seen).toBe(1);
    vi.advanceTimersByTime(COOLDOWN_MS);
    expect(seen).toBe(2);
  });

  it("holds at one a second for as long as the writing goes on", () => {
    let seen = 0;
    onNudge(() => seen++);
    for (let second = 0; second < 5; second++) {
      for (let i = 0; i < 20; i++) nudge();
      vi.advanceTimersByTime(COOLDOWN_MS);
    }
    // One at the leading edge, then one per second of writing.
    expect(seen).toBe(6);
  });

  it("does not broadcast again when nothing more was written", () => {
    let seen = 0;
    onNudge(() => seen++);
    nudge();
    vi.advanceTimersByTime(COOLDOWN_MS * 10);
    expect(seen).toBe(1);
  });

  it("counts each write once, and its trailing broadcast as no change of its own (AFK-7325)", () => {
    let seen = 0;
    onNudge(() => seen++);
    for (let i = 0; i < 3; i++) nudge();
    expect(changeCount()).toBe(3);
    vi.advanceTimersByTime(COOLDOWN_MS * 3);
    expect(seen).toBe(2);
    expect(changeCount(), "a reader that took in the burst reads no change after it").toBe(3);
  });

  it("is instant again once it has gone quiet", () => {
    let seen = 0;
    onNudge(() => seen++);
    nudge();
    vi.advanceTimersByTime(COOLDOWN_MS * 3);
    nudge();
    expect(seen).toBe(2);
  });
});
