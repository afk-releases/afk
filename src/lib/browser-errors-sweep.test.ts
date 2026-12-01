import { describe, expect, it } from "vitest";
import { browserErrorGroups, recordBrowserError } from "./store/bound/browser-errors";
import { sweepBrowserErrors } from "./browser-errors-sweep";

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
