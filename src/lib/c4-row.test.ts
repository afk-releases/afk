// AFK-14969. How many C4 shapes a frame draws in a row: as many as its width
// holds at 80%, never fewer than Mermaid's four, a source's own layout kept,
// and one count shared by an Architecture's frames.

import { describe, expect, it } from "vitest";
import { behindFull, boundariesInRow, nextFit, shapesInRow, wideRows, withRow } from "./c4-row";

describe("how many shapes a row of a frame holds", () => {
  it("takes the most whose row of 316n + 24px fits at 80%, as the frames measured on 23 Dec 2026", () => {
    // Full screen at 1440 × 900 and at 1920 × 1080, and the wide frame of 1,632px.
    expect(shapesInRow(1416)).toBe(5);
    expect(shapesInRow(1896)).toBe(7);
    expect(shapesInRow(1632)).toBe(6);
    // Exactly at the edge of six: (316 × 6 + 24) × 0.8.
    expect(shapesInRow(1536)).toBe(6);
    expect(shapesInRow(1535)).toBe(5);
  });

  it("never draws fewer than four, so the page's column and a phone draw as Mermaid's own count does", () => {
    expect(shapesInRow(690)).toBe(4);
    expect(shapesInRow(358)).toBe(4);
    expect(shapesInRow(1)).toBe(4);
  });

  it("sets boundaries side by side to two at four shapes and one past it", () => {
    expect([4, 5, 7, 8, 12].map(boundariesInRow)).toEqual([2, 1, 1, 1, 1]);
  });
});

describe("the source a frame draws", () => {
  const containers = 'C4Container\n  Container(web, "Web app")\n';

  it("adds the count at its end, after any marks", () => {
    expect(withRow(containers, 7)).toBe('C4Container\n  Container(web, "Web app")\n  UpdateLayoutConfig($c4ShapeInRow="7", $c4BoundaryInRow="1")\n');
    expect(withRow(containers, 4)).toContain('UpdateLayoutConfig($c4ShapeInRow="4", $c4BoundaryInRow="2")');
  });

  it("keeps a source's own layout as it is", () => {
    const own = `${containers}  UpdateLayoutConfig($c4ShapeInRow="2", $c4BoundaryInRow="1")\n`;
    expect(withRow(own, 7)).toBe(own);
  });

  it("leaves a Deployment view as Mermaid draws it, at the screen's limit", () => {
    const deployment = '%%{init: {}}%%\nC4Deployment\n  Deployment_Node(site, "A site") {\n  }\n';
    expect(withRow(deployment, 7)).toBe(deployment);
    expect(wideRows(deployment, 7)).toBe(false);
  });

  it("wraps its rows at the count alone only past four, and never where the source sets its own", () => {
    expect(wideRows(containers, 5)).toBe(true);
    expect(wideRows(containers, 4)).toBe(false);
    expect(wideRows(containers, null)).toBe(false);
    expect(wideRows(`${containers}  UpdateLayoutConfig($c4ShapeInRow="2")\n`, 7)).toBe(false);
  });

  it("is nothing until a count is known", () => {
    expect(withRow(containers, null)).toBeNull();
  });

  it("draws a grouped source one boundary a row at every count, so its callers never sit beside the product (AFK-14988)", () => {
    expect(withRow(containers, 4, true)).toContain('UpdateLayoutConfig($c4ShapeInRow="4", $c4BoundaryInRow="1")');
    expect(withRow(containers, 6, true)).toContain('UpdateLayoutConfig($c4ShapeInRow="6", $c4BoundaryInRow="1")');
    expect(withRow(containers, null, true)).toBeNull();
  });

  it("lets a grouped Deployment place take the count, wide past four (AFK-14988)", () => {
    const place = 'C4Deployment\n  Deployment_Node(site, "A site") {\n  }\n';
    expect(withRow(place, 6, true)).toContain('UpdateLayoutConfig($c4ShapeInRow="6", $c4BoundaryInRow="1")');
    expect(wideRows(place, 6, true)).toBe(true);
    expect(wideRows(place, 4, true)).toBe(false);
  });
});

describe("the count an Architecture's frames share", () => {
  const none = { shapes: null, fullFrame: null };

  it("takes the count any frame tells while none is in full screen", () => {
    expect(nextFit(none, "after", 5, false)).toEqual({ shapes: 5, fullFrame: null });
    expect(nextFit({ shapes: 5, fullFrame: null }, "before", 4, false)).toEqual({ shapes: 4, fullFrame: null });
  });

  it("takes the full-screen frame's count, and no other frame's until it leaves", () => {
    const full = nextFit({ shapes: 4, fullFrame: null }, "before", 7, true);
    expect(full).toEqual({ shapes: 7, fullFrame: "before" });
    expect(nextFit(full, "after", 4, false)).toBe(full);
    expect(nextFit(full, "before", 4, false)).toEqual({ shapes: 4, fullFrame: null });
  });

  it("names a frame behind another in full screen, and none while no frame is", () => {
    expect(behindFull({ shapes: 7, fullFrame: "before" }, "after")).toBe(true);
    expect(behindFull({ shapes: 7, fullFrame: "before" }, "before")).toBe(false);
    expect(behindFull({ shapes: 4, fullFrame: null }, "after")).toBe(false);
  });
});
