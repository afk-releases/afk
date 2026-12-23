import { describe, expect, it } from "vitest";
import { PAGE_WAIT_MS_MAX, PAGE_WAIT_VALUES_MAX, bandOf, engineOf, parsePageWaitReport } from "./page-waits";

const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";
const EDGE = `${CHROME} Edg/155.0.0.0`;
const FIREFOX = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0";
const IPHONE_CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/155.0.0.0 Mobile/15E148 Safari/604.1";
const IPAD_SAFARI = "Mozilla/5.0 (iPad; CPU OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";

/** What a page-wait report says, and how its browser and band are read (AFK-14906). */
describe("page waits", () => {
  it("reads the engine a user agent names, every iOS browser as WebKit", () => {
    expect(engineOf(SAFARI)).toBe("webkit");
    expect(engineOf(CHROME)).toBe("blink");
    expect(engineOf(EDGE)).toBe("blink");
    expect(engineOf(FIREFOX)).toBe("gecko");
    expect(engineOf(IPHONE_CHROME)).toBe("webkit");
    expect(engineOf(IPAD_SAFARI)).toBe("webkit");
    expect(engineOf("curl/8.7.1")).toBeNull();
  });

  it("bands a transcript under 500 rows, from 500 to 2,000, and over 2,000", () => {
    expect([0, 499, 500, 2000, 2001, 10_000].map(bandOf)).toEqual(["under-500", "under-500", "500-2000", "500-2000", "over-2000", "over-2000"]);
  });

  it("takes a report of engine, viewport and groups of waits, and nothing else of it", () => {
    const body = { engine: "blink", viewport: "phone", waits: [{ measure: "key", band: "500-2000", ms: [0, 12.5, PAGE_WAIT_MS_MAX], extra: "words" }], session: "s1", person: "p1" };
    expect(parsePageWaitReport(body)).toEqual({ report: { engine: "blink", viewport: "phone", waits: [{ measure: "key", band: "500-2000", ms: [0, 12.5, PAGE_WAIT_MS_MAX] }] } });
  });

  it("refuses a report whose fields fall outside what it may say", () => {
    const ok = { engine: "webkit", viewport: "desktop", waits: [{ measure: "open", band: "under-500", ms: [300] }] };
    const bad = (over: Record<string, unknown>, group: Record<string, unknown> = {}) =>
      parsePageWaitReport({ ...ok, ...over, ...(Object.keys(group).length ? { waits: [{ ...ok.waits[0], ...group }] } : {}) });
    expect(bad({})).toHaveProperty("report");
    expect(parsePageWaitReport(null)).toEqual({ error: "a JSON body is required" });
    expect(parsePageWaitReport([ok])).toEqual({ error: "a JSON body is required" });
    expect(bad({ engine: "trident" })).toHaveProperty("error", "engine is one of webkit, blink, gecko");
    expect(bad({ viewport: "watch" })).toHaveProperty("error", "viewport is phone or desktop");
    expect(bad({ waits: [] })).toHaveProperty("error", "waits is a list of groups");
    expect(bad({ waits: ["x"] })).toHaveProperty("error", "each group is an object");
    expect(bad({}, { measure: "scroll" })).toHaveProperty("error", "measure is one of open, key");
    expect(bad({}, { band: "huge" })).toHaveProperty("error", "band is one of under-500, 500-2000, over-2000");
    expect(bad({}, { ms: [] })).toHaveProperty("error", "ms is a list of waits");
    for (const v of [-1, PAGE_WAIT_MS_MAX + 1, Number.NaN, "12", null]) {
      expect(bad({}, { ms: [5, v] })).toHaveProperty("error", `each wait is a number of milliseconds from 0 to ${PAGE_WAIT_MS_MAX}`);
    }
  });

  it("refuses a report past its count of waits, across its groups", () => {
    const half = Array.from({ length: PAGE_WAIT_VALUES_MAX / 2 }, () => 8);
    const at = (extra: number) => ({
      engine: "gecko",
      viewport: "desktop",
      waits: [{ measure: "key", band: "under-500", ms: half }, { measure: "key", band: "500-2000", ms: [...half, ...Array(extra).fill(8)] }],
    });
    expect(parsePageWaitReport(at(0))).toHaveProperty("report");
    expect(parsePageWaitReport(at(1))).toEqual({ error: `a report carries at most ${PAGE_WAIT_VALUES_MAX} waits` });
  });
});
