import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// `driving/preload.cjs` is preloaded into a product's own Playwright run, and
// does nothing there or here without AFK_KIT_OUT: only its choice is read.
const require = createRequire(import.meta.url);
type Options = { isMobile?: boolean; deviceScaleFactor?: number; viewport?: { width: number; height: number }; recordVideo?: unknown };
const { kitContext } = require("../../plugin/afk/driving/preload.cjs") as {
  kitContext: (o: Options, at: { byVideo: boolean; out: string; size: (v: { width: number; height: number }) => { width: number; height: number } }) => Record<string, unknown>;
};
const { screencastSize } = require("../../plugin/afk/driving/rec.cjs") as { screencastSize: (v: { width: number; height: number }) => { width: number; height: number } };
const at = { byVideo: false, out: "/afk-record", size: screencastSize };

describe("the kit's pixel density (AFK-3685)", () => {
  it("raises a desktop context the test left at 1, as Desktop Chrome does, to 2", () => {
    expect(kitContext({ deviceScaleFactor: 1, viewport: { width: 1280, height: 720 } }, at)).toEqual({ deviceScaleFactor: 2 });
  });

  it("gives a desktop context with no scale 2", () => {
    expect(kitContext({}, at)).toEqual({ deviceScaleFactor: 2 });
  });

  it("keeps a desktop scale the test set above 1", () => {
    expect(kitContext({ deviceScaleFactor: 3 }, at)).toEqual({});
  });

  it("keeps a mobile context's scale, whatever it is", () => {
    expect(kitContext({ isMobile: true, deviceScaleFactor: 1 }, at)).toEqual({});
    expect(kitContext({ isMobile: true, deviceScaleFactor: 3 }, at)).toEqual({});
    expect(kitContext({ isMobile: true }, at)).toEqual({});
  });

  it("records by recordVideo at the screencast's size where Playwright is older than 1.64", () => {
    expect(kitContext({ deviceScaleFactor: 1, viewport: { width: 1280, height: 720 } }, { ...at, byVideo: true })).toEqual({
      deviceScaleFactor: 2,
      recordVideo: { dir: "/afk-record", size: { width: 1792, height: 1008 } },
    });
    expect(kitContext({ recordVideo: { dir: "/theirs" } }, { ...at, byVideo: true })).toEqual({ deviceScaleFactor: 2 });
  });
});
