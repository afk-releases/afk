import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { FRAME_H, FRAME_W, LABEL, MARGIN, layoutClip } from "./clip-layout.ts";

// `driving/rec.cjs` runs in the Playwright MCP's own Node process, which
// reaches nothing under src/, so it keeps its own copy of the clip's frame.
const require = createRequire(import.meta.url);
const { screencastSize } = require("../../plugin/afk/driving/rec.cjs") as {
  screencastSize: (v: { width: number; height: number }) => { width: number; height: number; scale: number };
};

const VIEWPORTS: [number, number][] = [
  [1280, 800],
  [1440, 900],
  [1024, 768],
  [1366, 768],
  [1194, 834],
  [834, 1194],
  [1920, 1080],
  [2560, 1440],
  [390, 844],
  [1512, 982],
  [1179, 820],
];

describe("screencastSize (AFK-1411)", () => {
  it("keeps the clip's frame as clip-layout.ts has it", async () => {
    const src = (await import("node:fs")).readFileSync(require.resolve("../../plugin/afk/driving/rec.cjs"), "utf8");
    for (const [name, value] of Object.entries({ FRAME_W, FRAME_H, MARGIN, LABEL })) {
      expect(src).toContain(`const ${name} = ${value};`);
    }
  });

  it("records a 1280×800 surface at 1600×1000, not 2560×1600", () => {
    expect(screencastSize({ width: 1280, height: 800 })).toEqual({ width: 1600, height: 1000, scale: 1.25 });
  });

  it("keeps the viewport's proportions exactly, both sides even, never past 2×", () => {
    for (const [w, h] of VIEWPORTS) {
      const s = screencastSize({ width: w, height: h });
      expect(s.width * h).toBe(s.height * w);
      expect(s.width % 2 + (s.height % 2)).toBe(0);
      expect(s.scale).toBeLessThanOrEqual(2);
      expect(s.scale).toBe(s.width / w);
    }
  });

  it("is at least what the clip draws a surface at alone, within the frame's box", () => {
    // Where the next exact size up is more pixels than the box, the one below
    // it; where there is no exact size short of 2×, 2×.
    const below = ["1366x768", "1512x982"];
    const twice = ["1179x820"];
    const box = (FRAME_W - 2 * MARGIN) * (FRAME_H - 2 * MARGIN - LABEL);
    for (const [w, h] of VIEWPORTS) {
      const s = screencastSize({ width: w, height: h });
      const drawn = layoutClip([{ w, h, density: 2 }]).scale;
      if (below.includes(`${w}x${h}`)) expect(s.scale).toBeLessThan(drawn);
      else expect(s.scale).toBeGreaterThanOrEqual(drawn);
      if (twice.includes(`${w}x${h}`)) expect(s.scale).toBe(2);
      else expect(s.width * s.height).toBeLessThanOrEqual(box);
    }
  });
});
