// @vitest-environment jsdom
//
// AFK-3494: after an act on a todo's pane, its journey line is held until a
// journey answer read at or after afk's answer to the act comes back,
// asking again while it waits, and let go after HOLD_MAX_MS at most.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_MAX_MS, HOLD_READ_MS, holdAfter, journeyHeld, useJourneyHold } from "./journey-hold";

const WRITTEN = "2026-11-17T04:00:00.500Z";
const BEFORE = { readAt: "2026-11-17T04:00:00.100Z" };
const AFTER = { readAt: "2026-11-17T04:00:00.700Z" };

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("journeyHeld", () => {
  it("holds a reading from before the act, and none yet; never one at or after it, or with nothing to hold against", () => {
    expect(journeyHeld(BEFORE, WRITTEN)).toBe(true);
    expect(journeyHeld(null, WRITTEN)).toBe(true);
    expect(journeyHeld({ readAt: WRITTEN }, WRITTEN)).toBe(false);
    expect(journeyHeld(AFTER, WRITTEN)).toBe(false);
    expect(journeyHeld(BEFORE, null)).toBe(false);
    expect(journeyHeld({}, WRITTEN)).toBe(false);
  });
});

describe("a pane's act and its journey line", () => {
  it("holds the line from the act's answer, asks again, and lets go once a reading after it lands", async () => {
    const refresh = vi.fn(async () => {});
    const { result, rerender } = renderHook(({ journey }) => useJourneyHold("t1", journey, refresh), { initialProps: { journey: BEFORE as { readAt?: string } | null } });
    expect(result.current).toBe(false);
    const answer = { ok: true, status: 200, data: { writtenAt: WRITTEN } };
    act(() => void expect(holdAfter({ id: "t1" }, answer)).toBe(answer));
    // Held at once, with a read asked for, and again each HOLD_READ_MS while the reading is from before.
    expect(result.current).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => void vi.advanceTimersByTime(HOLD_READ_MS * 2));
    expect(refresh).toHaveBeenCalledTimes(3);
    // Another look still from before the act keeps it held.
    rerender({ journey: { readAt: "2026-11-17T04:00:00.400Z" } });
    expect(result.current).toBe(true);
    rerender({ journey: AFTER });
    expect(result.current).toBe(false);
    // Let go: an older reading drawn later holds nothing, and no more reads are asked for.
    rerender({ journey: BEFORE });
    expect(result.current).toBe(false);
    const asked = refresh.mock.calls.length;
    await act(async () => void vi.advanceTimersByTime(HOLD_READ_MS * 3));
    expect(refresh).toHaveBeenCalledTimes(asked);
  });

  it("lets go after HOLD_MAX_MS where no reading after the act comes", async () => {
    const refresh = vi.fn(async () => {});
    const { result } = renderHook(() => useJourneyHold("t2", BEFORE, refresh));
    act(() => void holdAfter({ id: "t2" }, { ok: true, data: { writtenAt: WRITTEN } }));
    expect(result.current).toBe(true);
    await act(async () => void vi.advanceTimersByTime(HOLD_MAX_MS));
    expect(result.current).toBe(false);
  });

  it("holds nothing where the act was refused, or afk's answer says no time", () => {
    const refresh = vi.fn(async () => {});
    const { result } = renderHook(() => useJourneyHold("t3", BEFORE, refresh));
    act(() => void holdAfter({ id: "t3" }, { ok: false, data: { error: "thaw it first", writtenAt: WRITTEN } }));
    expect(result.current).toBe(false);
    act(() => void holdAfter({ id: "t3" }, { ok: true, data: {} }));
    expect(result.current).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });
});
