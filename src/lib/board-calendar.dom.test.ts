// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boardTimeZone, dayKey, ZONE_ATTRIBUTE } from "./board-calendar";
import { untilDay } from "./scheduled";

/**
 * The board's days in the browser (AFK-2778): cut in the zone the server
 * resolved, which the root layout writes on `<html>`, and in no zone of the
 * browser's own. `test-setup.ts` seeds the attribute as the layout does;
 * each test here sets it for itself.
 */

const html = () => document.documentElement;
const seeded = html().getAttribute(ZONE_ATTRIBUTE);

afterEach(() => {
  if (seeded === null) html().removeAttribute(ZONE_ATTRIBUTE);
  else html().setAttribute(ZONE_ATTRIBUTE, seeded);
});

describe("the board's zone in the browser", () => {
  it("cuts the server's day for a zone that is neither London's nor the process's", () => {
    const zone = "America/New_York";
    html().setAttribute(ZONE_ATTRIBUTE, zone);
    // 02:00 UTC on 14 Oct: the 14th in London and in UTC, still the 13th in New York.
    const at = new Date("2026-10-14T02:00:00Z");
    expect(boardTimeZone()).toBe(zone);
    expect(dayKey(at)).toBe(dayKey(at, boardTimeZone({ AFK_TIME_ZONE: zone })));
    expect(dayKey(at)).toBe("2026-10-13");
    expect(untilDay("2026-10-14", at)).toBe("in 1 day");
  });

  it("throws where the layout wrote no zone, rather than guessing one", () => {
    html().removeAttribute(ZONE_ATTRIBUTE);
    expect(() => dayKey(new Date())).toThrow(/not on <html>/);
  });

  it("is written on every <html> the root layout renders", () => {
    const layout = readFileSync(path.join(__dirname, "../app/layout.tsx"), "utf8");
    const tags = layout.match(/<html\s[^>]*>/g) ?? [];
    expect(tags).toHaveLength(2);
    for (const tag of tags) expect(tag).toContain(`${ZONE_ATTRIBUTE}={boardTimeZone()}`);
  });
});
