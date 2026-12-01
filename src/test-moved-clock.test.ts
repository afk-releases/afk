import { afterEach, describe, expect, it, vi } from "vitest";
import { clockShift, installMovedClock, keepMoved } from "./test-moved-clock";

/** 3 days 11 h 23 min, the offset `pnpm test:moved-clock` sets. */
const SHIFT = ((3 * 24 + 11) * 60 + 23) * 60_000;

/** How far `Date.now()` stands from the clock `performance` reads, which the move never reaches. */
const offset = () => Date.now() - (performance.timeOrigin + performance.now());

/**
 * Read `read` between two reads of `Date.now()`, so the check holds however
 * long the thread is held between them. `Date()` is a string to the second,
 * so `grain` floors the earlier read to that second (AFK-9373).
 */
function expectNowBetween(read: () => number, grain = 1) {
  const earlier = Date.now();
  const value = read();
  const later = Date.now();
  expect(value).toBeGreaterThanOrEqual(Math.floor(earlier / grain) * grain);
  expect(value).toBeLessThanOrEqual(later);
}

describe("the moved clock (AFK-8074)", () => {
  let restore = () => {};
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    restore();
  });

  it("is in place only where AFK_CLOCK_SHIFT_MS names an offset", () => {
    expect(Math.abs(offset() - (clockShift(process.env) ?? 0))).toBeLessThan(1_000);
  });

  it("reads the offset from AFK_CLOCK_SHIFT_MS, and refuses one that is not a number", () => {
    expect(clockShift({})).toBeNull();
    expect(clockShift({ AFK_CLOCK_SHIFT_MS: "300180000" })).toBe(SHIFT);
    expect(() => clockShift({ AFK_CLOCK_SHIFT_MS: "3d" })).toThrow(/not a number/);
  });

  it("moves new Date(), Date() and Date.now() ahead at real speed, and nothing made from a value", () => {
    const before = offset();
    restore = installMovedClock(SHIFT);
    expect(Math.abs(offset() - SHIFT)).toBeLessThan(1_000);
    expectNowBetween(() => new Date().getTime());
    expectNowBetween(() => new Date(Date()).getTime(), 1_000);
    expect(new Date().toISOString().slice(0, 10)).not.toBe(new Date(Date.now() - SHIFT).toISOString().slice(0, 10));
    expect(new Date(0).getTime()).toBe(0);
    expect(new Date(2026, 10, 18).getDate()).toBe(18);
    expect(Date.parse("2026-11-18T00:00:00Z")).toBe(Date.UTC(2026, 10, 18));
    expect(new Date()).toBeInstanceOf(Date);
    class Later extends Date {}
    expect(new Later(5).getTime()).toBe(5);
    restore();
    expect(Math.abs(offset() - before)).toBeLessThan(1_000);
  });

  it("reads Date() as its second however long the thread is held before Date.now() follows (AFK-9373)", () => {
    restore = installMovedClock(0);
    const edge = 999 - (Date.now() % 1_000);
    restore();
    restore = installMovedClock(SHIFT + edge);
    let late = 0;
    expectNowBetween(() => {
      const read = new Date(Date()).getTime();
      while (Date.now() < read + 1_000);
      late = Date.now() - read;
      return read;
    }, 1_000);
    expect(late).toBeGreaterThanOrEqual(1_000);
  });

  it("leaves vi.setSystemTime under fake timers the clock it asks for, and comes back after", () => {
    restore = installMovedClock(SHIFT);
    const moved = offset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(new Date().toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(Date.now()).toBe(Date.UTC(2026, 0, 1));
    vi.advanceTimersByTime(60_000);
    expect(new Date().toISOString()).toBe("2026-01-01T00:01:00.000Z");
    vi.useRealTimers();
    expect(Math.abs(offset() - moved)).toBeLessThan(1_000);
  });

  it("comes back where vi.useRealTimers put the real Date after vi.setSystemTime without fake timers", () => {
    const before = globalThis.Date;
    restore = installMovedClock(SHIFT);
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(new Date().toISOString()).toBe("2026-01-01T00:00:00.000Z");
    vi.useRealTimers();
    expect(Math.abs(offset())).toBeLessThan(1_000);
    keepMoved(SHIFT)();
    expect(Math.abs(offset() - SHIFT)).toBeLessThan(1_000);
    globalThis.Date = before;
  });

  it("starts fake timers at the moved now where a test sets no time", () => {
    restore = installMovedClock(SHIFT);
    const moved = Date.now();
    vi.useFakeTimers();
    expect(Math.abs(Date.now() - moved)).toBeLessThan(1_000);
  });

  describe("under a spy on Date.now (AFK-8798)", () => {
    it("reads a mocked value as the test set it, and new Date() ignores the spy", () => {
      restore = installMovedClock(SHIFT);
      vi.spyOn(Date, "now").mockReturnValue(1_795_519_813_085);
      expect(Date.now()).toBe(1_795_519_813_085);
      expect(Math.abs(new Date().getTime() - (performance.timeOrigin + performance.now() + SHIFT))).toBeLessThan(1_000);
    });

    it("runs an implementation that calls a Date.now saved before the spy once, on the moved clock", () => {
      restore = installMovedClock(SHIFT);
      const saved = Date.now.bind(Date);
      const spy = vi.spyOn(Date, "now").mockImplementation(() => saved() + 1);
      expect(Math.abs(offset() - SHIFT)).toBeLessThan(1_000);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("reads the moved clock through a spy with no mock", () => {
      restore = installMovedClock(SHIFT);
      const spy = vi.spyOn(Date, "now");
      expect(Math.abs(offset() - SHIFT)).toBeLessThan(1_000);
      expect(spy).toHaveBeenCalledOnce();
    });

    it("leaves the real Date unspied and unmoved once the spy and the move are put back", () => {
      const before = globalThis.Date;
      restore = installMovedClock(SHIFT);
      vi.spyOn(Date, "now").mockReturnValue(5);
      vi.restoreAllMocks();
      const moved = Date.now;
      Date.now = () => 7;
      expect(Date.now()).toBe(7);
      Date.now = moved;
      expect(Math.abs(offset() - SHIFT)).toBeLessThan(1_000);
      restore();
      expect(globalThis.Date).toBe(before);
      expect(Math.abs(offset() - (clockShift(process.env) ?? 0))).toBeLessThan(1_000);
    });
  });
});
