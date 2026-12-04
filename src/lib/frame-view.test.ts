// AFK-11928. The view arithmetic a C4 view's frame and a design board's
// frame share, each with its own bounds: a C4 view zooms from 10% to 400% and
// may move until half its frame is empty, a board zooms from its fitted size
// and always covers its frame.

import { describe, expect, it } from "vitest";
import { clampScale, clampView, zoomAt } from "./frame-view";

const C4 = { min: 0.1, max: 4 };

describe("the view arithmetic", () => {
  it("zooms about a point, keeping what is under it there, within the bounds it is given", () => {
    expect(zoomAt({ scale: 1, x: 0, y: 0 }, 2, { x: 100, y: 50 }, C4)).toEqual({ scale: 2, x: -100, y: -50 });
    expect(zoomAt({ scale: 1, x: 0, y: 0 }, 99, { x: 0, y: 0 }, C4).scale).toBe(4);
    expect(zoomAt({ scale: 1, x: 0, y: 0 }, 0.01, { x: 0, y: 0 }, C4).scale).toBe(0.1);
    // A board's floor is its fitted size.
    expect(zoomAt({ scale: 0.8, x: 0, y: 0 }, 0.5, { x: 0, y: 0 }, { min: 0.8, max: 4 })).toEqual({ scale: 0.8, x: 0, y: 0 });
    expect(clampScale(5, { min: 0.77, max: 4 })).toBe(4);
  });

  it("keeps a C4 view within half its frame by default", () => {
    expect(clampView({ scale: 1, x: -5000, y: 400 }, { w: 1000, h: 600 }, { w: 2000, h: 800 })).toEqual({ scale: 1, x: -1500, y: 300 });
  });

  it("keeps a board with no slack covering its frame, and pins a fitted one at its corner", () => {
    const frame = { w: 1000, h: 625 };
    const board = { w: 1440, h: 900 };
    expect(clampView({ scale: 1, x: -5000, y: 400 }, frame, board, 0)).toEqual({ scale: 1, x: -440, y: 0 });
    expect(clampView({ scale: 1, x: 300, y: -5000 }, frame, board, 0)).toEqual({ scale: 1, x: 0, y: -275 });
    const fit = 1000 / 1440;
    const pinned = clampView({ scale: fit, x: -40, y: 30 }, frame, board, 0);
    expect(pinned.x).toBeCloseTo(0, 9);
    expect(pinned.y).toBeCloseTo(0, 9);
  });
});
