import { afterEach, describe, expect, it } from "vitest";
import { forgetPressure, notePressure, PRESSURE_GAP_MS, PRESSURE_HOLD_MS, stalledAtLoss, stalledWords } from "./pressure";

const MIN = 60_000;
const T0 = Date.parse("2026-11-13T10:00:00.000Z");

describe("a session stalled for memory (AFK-3602)", () => {
  afterEach(() => forgetPressure());

  it("is stalled once its full pressure has stayed at or above the threshold for the hold, and moves once", () => {
    for (let m = 0; m < 10; m++) expect(notePressure("s", 50, T0 + m * MIN)).toBeNull();
    expect(notePressure("s", 78, T0 + PRESSURE_HOLD_MS)).toEqual({ since: T0, at: T0 + PRESSURE_HOLD_MS, pct: 78 });
    expect(notePressure("s", 78, T0 + PRESSURE_HOLD_MS + MIN)).toBeNull();
  });

  it("starts again after a reading below it, or a gap with no report", () => {
    for (let m = 0; m < 9; m++) notePressure("s", 90, T0 + m * MIN);
    notePressure("s", 49.9, T0 + 9 * MIN);
    expect(notePressure("s", 90, T0 + 10 * MIN)).toBeNull();
    expect(notePressure("s", 90, T0 + 19 * MIN)).toBeNull();
    // Readings resumed after a gap say nothing of the minutes missed.
    const t1 = T0 + 19 * MIN + PRESSURE_GAP_MS + 1;
    for (let m = 0; m < 10; m++) expect(notePressure("s", 90, t1 + m * MIN)).toBeNull();
    expect(notePressure("s", 90, t1 + 10 * MIN)).toEqual({ since: t1, at: t1 + 10 * MIN, pct: 90 });
  });

  it("is stalled at its runner's loss where its last reading, recent, was high", () => {
    notePressure("high", 80, T0);
    notePressure("low", 20, T0);
    expect(stalledAtLoss("high", T0 + 2 * MIN)).toEqual({ since: T0, at: T0, pct: 80 });
    expect(stalledAtLoss("high", T0 + 2 * MIN)).toBeNull();
    expect(stalledAtLoss("low", T0 + 2 * MIN)).toBeNull();
    notePressure("old", 80, T0);
    expect(stalledAtLoss("old", T0 + PRESSURE_GAP_MS + 1)).toBeNull();
    expect(stalledAtLoss("never", T0)).toBeNull();
  });

  it("says how stalled, and for how long", () => {
    expect(stalledWords({ since: T0, at: T0 + 10 * MIN, pct: 78.02 })).toBe("full at 78% for 10 min");
    expect(stalledWords({ since: T0, at: T0, pct: 80.5 }, true)).toBe("full at 81% when its runner went silent");
  });
});
