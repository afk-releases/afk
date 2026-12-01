import { describe, expect, it } from "vitest";
import { eventTimings, forecastOf } from "./forecast";

const NOW = Date.parse("2026-10-28T12:00:00.000Z");
const iso = (h: number) => new Date(NOW + h * 3_600_000).toISOString();
const PLAIN = {
  rolesOn: [],
  lastArchPassAt: null,
  archPassIntervalDays: null,
  lastUxPassAt: null,
  uxPassIntervalDays: null,
  lastSecurityPassAt: null,
  securityPassIntervalDays: null,
};

describe("forecastOf", () => {
  it("takes a reading's proves-after refs, and reads no wait as none", () => {
    expect(forecastOf({ anchor: null, windowHours: null, event: null, provesAfter: ["AFK-1"] })).toEqual({ anchor: null, windowHours: null, event: null, provesAfter: ["AFK-1"] });
    expect(forecastOf({ anchor: null, windowHours: null, event: null, provesAfter: [] })).toBeNull();
    expect(forecastOf(null)).toBeNull();
  });

  it("takes no anchor, window or event, stored readings included (AFK-11672)", () => {
    expect(forecastOf({ anchor: { kind: "delivery", target: "hub" }, windowHours: 24, event: null, provesAfter: ["AFK-1"] })).toEqual({
      anchor: null,
      windowHours: null,
      event: null,
      provesAfter: ["AFK-1"],
    });
    expect(forecastOf({ anchor: { kind: "install" }, windowHours: 168, event: null, provesAfter: [] })).toBeNull();
    expect(forecastOf({ anchor: null, windowHours: 72, event: null, provesAfter: [] })).toBeNull();
    expect(forecastOf({ anchor: null, windowHours: null, event: "tech-lead", provesAfter: [] })).toBeNull();
    // The deck, retired (AFK-3576), reads as none as any event does.
    expect(forecastOf({ anchor: null, windowHours: null, event: "deck", provesAfter: [] })).toBeNull();
  });
});

describe("eventTimings", () => {
  it("times an event the product doesn't schedule by the record's last occurrence and median gap", () => {
    const t = eventTimings(PLAIN, { "tech-lead": { lastAt: iso(-2), gapHours: 3, slipHours: 0 }, do: { lastAt: iso(-1), gapHours: null, slipHours: 0 } }, NOW);
    expect(t["tech-lead"]).toEqual({ at: iso(-2), everyHours: 3, slipHours: 0 });
    // One occurrence has no cadence.
    expect(t.do).toBeUndefined();
  });

  it("times a pass at its interval after the last, and leaves out a deck the product doesn't schedule", () => {
    const t = eventTimings({ ...PLAIN, lastUxPassAt: iso(-24), uxPassIntervalDays: 7 }, { deck: { lastAt: iso(-5), gapHours: 168, slipHours: 1 } }, NOW);
    expect(t["ux-pass"]).toEqual({ at: iso(-24 + 168), everyHours: 168, slipHours: 0 });
    expect(t.deck).toBeUndefined();
  });

  it("times no deck once the demo cadence is retired, whatever the record says (AFK-1955)", () => {
    const t = eventTimings({ ...PLAIN, rolesOn: ["product_manager"] }, { deck: { lastAt: iso(-5), gapHours: 168, slipHours: 1.5 } }, NOW);
    expect(t.deck).toBeUndefined();
  });
});
