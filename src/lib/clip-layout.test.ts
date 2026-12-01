import { describe, expect, it } from "vitest";
import { FRAME_H, FRAME_W, GAP, LABEL, MARGIN, layoutClip, type PlacedSurface } from "./clip-layout";

/** AFK-552's prototype surfaces, in logical pixels. */
const till = { w: 852, h: 393, density: 3 }; // iPhone 16, landscape
const till16e = { w: 844, h: 390, density: 3 };
const phone = { w: 393, h: 852, density: 3 }; // iPhone 16, upright
const office = (w: number, h: number) => ({ w, h, density: 2 });

function inFrame(p: PlacedSurface) {
  expect(p.x).toBeGreaterThanOrEqual(MARGIN - 2);
  expect(p.y - LABEL).toBeGreaterThanOrEqual(MARGIN - 2);
  expect(p.x + p.w).toBeLessThanOrEqual(FRAME_W - MARGIN + 2);
  expect(p.y + p.h).toBeLessThanOrEqual(FRAME_H - MARGIN + 2);
  for (const n of [p.x, p.y, p.w, p.h]) expect(n % 2).toBe(0);
}

describe("layoutClip", () => {
  it("A: a till and a back office side by side at 0.867", () => {
    const l = layoutClip([till, office(1280, 860)]);
    expect(l.shape).toBe("row(0, 1)");
    expect(l.scale).toBeCloseTo(0.867, 3);
    l.surfaces.forEach(inFrame);
    const [t, b] = l.surfaces;
    expect(b.x - (t.x + t.w)).toBeCloseTo(GAP, -1);
    // Each centred across the row: the till sits mid-height beside the taller browser.
    expect(t.y + t.h / 2).toBeCloseTo(b.y + b.h / 2, -1);
  });

  it("B: the back office left of two tills stacked, all at 0.806", () => {
    const l = layoutClip([office(1440, 900), till, till16e]);
    expect(l.shape).toBe("row(0, col(1, 2))");
    expect(l.scale).toBeCloseTo(0.806, 3);
    l.surfaces.forEach(inFrame);
    const [b, t1, t2] = l.surfaces;
    expect(t1.x).toBeGreaterThan(b.x + b.w);
    expect(t2.y).toBeGreaterThan(t1.y + t1.h);
  });

  it("C: a till over an upright phone, left of the back office, at 0.745", () => {
    const l = layoutClip([till, phone, office(1440, 900)]);
    expect(l.shape).toBe("row(col(0, 1), 2)");
    expect(l.scale).toBeCloseTo(0.7454, 3);
    l.surfaces.forEach(inFrame);
    // The phone is centred under the till, across the column.
    const [t, p] = l.surfaces;
    expect(p.x + p.w / 2).toBeCloseTo(t.x + t.w / 2, -1);
  });

  it("keeps the journey's order where another order is no more than 2% larger", () => {
    // Fed browser before phone, the in-order row(col(till, browser), phone)
    // fits at 0.741, within 2% of C's 0.745 (col(0, row(1, 2)) ties it).
    const l = layoutClip([till, office(1280, 860), phone]);
    expect(["row(col(0, 1), 2)", "col(0, row(1, 2))"]).toContain(l.shape);
    expect(l.scale).toBeCloseTo(0.7406, 3);
  });

  it("reorders where that is more than 2% larger", () => {
    // A browser between two tills: the tills stacked left of it beat
    // anything that keeps the browser in the middle.
    const l = layoutClip([till, office(1440, 900), till16e]);
    expect(l.shape).toBe("row(col(0, 2), 1)");
    expect(l.scale).toBeCloseTo(0.806, 3);
    l.surfaces.forEach(inFrame);
  });

  it("caps a lone surface at its density, centred", () => {
    const l = layoutClip([office(400, 300)]);
    expect(l.scale).toBe(2);
    const [s] = l.surfaces;
    expect([s.w, s.h]).toEqual([800, 600]);
    expect(s.x).toBe((FRAME_W - 800) / 2);
    expect(s.y).toBe((FRAME_H - 600 - LABEL) / 2 + LABEL);
  });

  it("keeps the journey's order on a tie", () => {
    // Both small enough to sit at their cap either way round.
    const l = layoutClip([office(300, 200), office(200, 300)]);
    expect(l.scale).toBe(2);
    expect(l.surfaces[0].x).toBeLessThan(l.surfaces[1].x);
  });

  it("refuses a surface with no density", () => {
    expect(() => layoutClip([{ w: 100, h: 100, density: 0 }])).toThrow(/density/);
  });
});
