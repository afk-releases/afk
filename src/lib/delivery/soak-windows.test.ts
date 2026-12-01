import { describe, expect, it } from "vitest";
import type { RouteReading } from "../domain/delivery-chains";
import type { MaintenanceWindow } from "../ops-schedule-types";
import { floorAside, outsideWindows, readingsAside } from "./soak-windows";

/**
 * A place's maintenance windows over a soak (AFK-12236): the floor sets aside
 * the windows' own time, the readings the whole hours a window overlaps.
 */

const HOUR = 3_600_000;
const w = (day: number, hhmm: string, hours: number, text: string): MaintenanceWindow => ({ day, minute: Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)), hours, text });
const at = (iso: string) => new Date(iso);
const hourly = (fromIso: string, n: number) => Array.from({ length: n }, (_, i) => ({ hour: new Date(Date.parse(fromIso) + i * HOUR).toISOString() }) as RouteReading);

describe("a place's maintenance windows over a soak (AFK-12236)", () => {
  it("sets aside a window off the hour as its own time for the floor and as the whole hours it overlaps for the readings", () => {
    const off = [w(0, "12:30", 3, "Sun 12:30 3h")];
    const from = at("2026-11-29T10:00:00.000Z");
    const to = at("2026-11-29T18:00:00.000Z");
    expect(floorAside(off, from, to)).toEqual({ ms: 3 * HOUR, spells: [{ start: Date.parse("2026-11-29T12:30:00.000Z"), end: Date.parse("2026-11-29T15:30:00.000Z"), window: "Sun 12:30 3h" }] });
    expect(readingsAside(off, from, to).ms).toBe(4 * HOUR);
    expect(outsideWindows(hourly("2026-11-29T10:00:00.000Z", 8), off).map((r) => r.hour.slice(11, 13))).toEqual(["10", "11", "16", "17"]);
  });

  it("counts two windows that overlap each other once, and cuts each to the soak's span", () => {
    const both = [w(0, "08:00", 4, "Sun 08:00 4h"), w(0, "10:00", 4, "Sun 10:00 4h")];
    expect(floorAside(both, at("2026-11-29T00:00:00.000Z"), at("2026-11-30T00:00:00.000Z")).ms).toBe(6 * HOUR);
    const cut = floorAside(both, at("2026-11-29T09:00:00.000Z"), at("2026-11-29T11:00:00.000Z"));
    expect(cut.ms).toBe(2 * HOUR);
    expect(cut.spells.map((s) => [new Date(s.start).toISOString().slice(11, 16), new Date(s.end).toISOString().slice(11, 16)])).toEqual([
      ["09:00", "11:00"],
      ["10:00", "11:00"],
    ]);
  });

  it("finds a window that runs past midnight into the next week, and every week's over a long soak", () => {
    const sat = [w(6, "22:00", 4, "Sat 22:00 4h")];
    // Saturday 28 Nov 22:00 to Sunday 29 Nov 02:00, read from Sunday's first hour.
    expect(floorAside(sat, at("2026-11-29T00:00:00.000Z"), at("2026-11-29T06:00:00.000Z")).ms).toBe(2 * HOUR);
    expect(floorAside(sat, at("2026-11-20T00:00:00.000Z"), at("2026-12-07T00:00:00.000Z")).spells).toHaveLength(3);
    expect(floorAside(sat, at("2026-11-29T03:00:00.000Z"), at("2026-12-05T21:00:00.000Z"))).toEqual({ ms: 0, spells: [] });
  });

  it("sets nothing aside where the line declares no window", () => {
    expect(floorAside(undefined, at("2026-11-29T00:00:00.000Z"), at("2026-11-30T00:00:00.000Z"))).toEqual({ ms: 0, spells: [] });
    const kept = hourly("2026-11-29T10:00:00.000Z", 3);
    expect(outsideWindows(kept, [])).toBe(kept);
  });
});
