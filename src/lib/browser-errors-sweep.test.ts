import { describe, expect, it } from "vitest";
import type { PageWaitReport } from "./domain/page-waits";
import { browserErrorGroups, recordBrowserError } from "./store/bound/browser-errors";
import { deletePageWaitsBefore, pageWaitFigures, recordPageWaits } from "./store/bound/page-waits";
import { browserErrorsClock, sweepBrowserErrors, sweepPageWaits } from "./browser-errors-sweep";

/** The clock deletes browser error groups last seen over 30 days ago (AFK-2872). */
describe("sweepBrowserErrors", () => {
  it("deletes groups past 30 days and keeps those seen since", async () => {
    const build = `sweep-${Math.random().toString(36).slice(2, 10)}`;
    const base = { kind: "window", message: "m", stack: "", digest: null, route: "/", build, serverBuild: null, viewport: "phone", hidden: false, automated: false } as const;
    const now = new Date("2026-11-01T12:00:00.000Z");
    await recordBrowserError({ ...base, name: "Past", at: "2026-10-02T11:59:00.000Z" });
    await recordBrowserError({ ...base, name: "Within", at: "2026-10-02T12:01:00.000Z" });
    expect(await sweepBrowserErrors(now)).toBe(1);
    expect((await browserErrorGroups({ build })).map((g) => g.name)).toEqual(["Within"]);
  });
});

/** The same clock deletes page waits recorded over 90 days ago (AFK-14930). */
describe("sweepPageWaits", () => {
  it("deletes waits past 90 days and keeps those recorded since", async () => {
    // A `now` in 2020, so the cutoff falls before every wait another file of the run writes.
    const now = new Date("2020-06-01T12:00:00.000Z");
    const cutoff = now.getTime() - 90 * 24 * 3600_000;
    const at = (ms: number) => new Date(ms).toISOString();
    const report = (ms: number): PageWaitReport => ({ engine: "gecko", viewport: "phone", waits: [{ measure: "open", band: "under-500", ms: [ms] }] });
    const window = { from: at(cutoff - 3_600_000), to: at(cutoff + 3_600_000) };
    // Empty the window first, so a retry starts from the same rows.
    await deletePageWaitsBefore(window.to);
    await recordPageWaits(report(11), at(cutoff - 60_000));
    await recordPageWaits(report(22), at(cutoff + 60_000));
    expect((await pageWaitFigures(window)).map((f) => f.count)).toEqual([2]);
    expect(await sweepPageWaits(now)).toBe(1);
    expect((await pageWaitFigures(window)).map((f) => [f.count, f.p50])).toEqual([[1, 22]]);
  });

  it("runs on the browser errors' clock", async () => {
    const window = { from: "2019-01-01T00:00:00.000Z", to: "2019-01-02T00:00:00.000Z" };
    await recordPageWaits({ engine: "blink", viewport: "phone", waits: [{ measure: "key", band: "under-500", ms: [5] }] }, "2019-01-01T12:00:00.000Z");
    expect(await pageWaitFigures(window)).toHaveLength(1);
    await browserErrorsClock.tick(new Date());
    expect(await pageWaitFigures(window)).toEqual([]);
  });
});
