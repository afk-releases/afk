// @vitest-environment jsdom
//
// AFK-11928. A board on a design's page zooms inside its frame: −, + and Fit
// in its heading row, ⌘ or Ctrl with the wheel, a drag once zoomed, a pinch,
// and the keys with focus on afk's clear layer over the frame. The frame
// keeps its size, the board zooms from its fitted size to 400% and covers its
// frame once zoomed in, and nothing it does reaches past the layer.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignPageData } from "@/lib/design-page";
import DesignView from "./DesignView";
import { centred, fittedScale } from "./BoardZoom";
import { expectAccessible } from "./test-a11y";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/designs/d1" }));
vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));

const data: DesignPageData = {
  id: "d1",
  title: "Planner",
  version: 1,
  latest: 1,
  versions: [{ version: 1, note: "a", createdAt: "2026-10-12T00:00:00.000Z" }],
  note: "a",
  manifest: { title: "Planner", boards: [{ file: "desk.html", title: "Desk", frame: "desk", w: 1440, h: 900 }], notes: [] },
  base: "https://host.example.ts.net:8443/d/TOKEN/",
  parent: { href: "/todos/AFK-1", label: "AFK-1" },
  owner: { label: "Draw it", ref: "AFK-1", href: "/todos/AFK-1" },
  drawnBy: null,
  scope: null,
  pdf: null,
};

// jsdom lays nothing out: every box is `width` × 625 at the page's corner, and a resize is ours to send.
let width = 1000;
let resized: (() => void)[] = [];
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => (width * 900) / 1440 });
});
afterAll(() => {
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
beforeEach(() => {
  width = 1000;
  resized = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: () => void) {}
      observe() {
        resized.push(this.callback);
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const level = () => screen.getByRole("status", { name: "Zoom level" }).textContent;
const layer = () => screen.getByRole("group", { name: "Desk" });
const frame = () => document.querySelector("iframe")!;
const fitButton = () => screen.getByRole("button", { name: "Fit" });
/** The board's place in its frame, read from the frame's transform. */
const place = () => {
  const m = /translate\((-?[\d.e-]+)px, (-?[\d.e-]+)px\) scale\(([\d.e-]+)\)/.exec(frame().style.transform)!;
  return { x: Math.round(Number(m[1])), y: Math.round(Number(m[2])), scale: Number(m[3]) };
};

describe("a board's zoom on the design page", () => {
  it("fits the board to its frame, and −, + and Fit zoom it while the frame keeps its size", async () => {
    render(<DesignView data={data} />);
    expect(level()).toBe("69%");
    expect(fitButton().hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Zoom out" }).hasAttribute("disabled")).toBe(true);
    const stage = frame().parentElement!;
    expect([stage.style.aspectRatio, stage.style.maxWidth]).toEqual(["1440 / 900", "1440px"]);
    expect(stage.parentElement!.className).toContain("border-border");

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level()).toBe("87%");
    expect(fitButton().hasAttribute("disabled")).toBe(false);
    // Zoomed about the frame's middle, and the rule tinted toward the brand.
    expect(place()).toMatchObject({ x: -125, y: -78 });
    expect(stage.parentElement!.className).toContain("border-primary/60");
    expect([stage.style.aspectRatio, stage.style.maxWidth]).toEqual(["1440 / 900", "1440px"]);
    await expectAccessible(document.body, "BoardZoom zoomed");

    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(level()).toBe("69%");
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(fitButton());
    expect(level()).toBe("69%");
    expect(place()).toMatchObject({ x: 0, y: 0 });
    expect(fitButton().hasAttribute("disabled")).toBe(true);
  });

  it("stops + at 400%", () => {
    render(<DesignView data={data} />);
    for (let i = 0; i < 12; i++) fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level()).toBe("400%");
    expect(screen.getByRole("button", { name: "Zoom in" }).hasAttribute("disabled")).toBe(true);
  });

  it("zooms about the pointer with ⌘ or Ctrl and the wheel, and leaves the wheel alone to scroll the page", () => {
    render(<DesignView data={data} />);
    const plain = new WheelEvent("wheel", { deltaY: -50, bubbles: true, cancelable: true, clientX: 0, clientY: 0 });
    act(() => void layer().dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(false);
    expect(level()).toBe("69%");
    const ctrl = new WheelEvent("wheel", { deltaY: -50, ctrlKey: true, bubbles: true, cancelable: true, clientX: 0, clientY: 0 });
    act(() => void layer().dispatchEvent(ctrl));
    expect(ctrl.defaultPrevented).toBe(true);
    expect(level()).toBe("114%");
    // About the pointer at the frame's corner, so the corner stays put.
    expect(place()).toMatchObject({ x: 0, y: 0 });
    const meta = new WheelEvent("wheel", { deltaY: 50, metaKey: true, bubbles: true, cancelable: true });
    act(() => void layer().dispatchEvent(meta));
    expect(level()).toBe("69%");
  });

  it("moves a zoomed board with a drag, stopping flush at its edges, and leaves a fitted one where it is", () => {
    render(<DesignView data={data} />);
    fireEvent.pointerDown(layer(), { pointerType: "mouse", button: 0, pointerId: 1, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(layer(), { pointerType: "mouse", pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(layer(), { pointerType: "mouse", pointerId: 1 });
    expect(place()).toMatchObject({ x: 0, y: 0 });
    expect(layer().style.touchAction).toBe("pan-y");

    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level()).toBe("136%");
    expect(layer().style.touchAction).toBe("none");
    const before = place();
    fireEvent.pointerDown(layer(), { pointerType: "mouse", button: 0, pointerId: 1, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(layer(), { pointerType: "mouse", pointerId: 1, clientX: 450, clientY: 280 });
    expect(place()).toMatchObject({ x: before.x - 50, y: before.y - 20 });
    // Dragged far past its corner, it stops with no band beyond its edge.
    fireEvent.pointerMove(layer(), { pointerType: "mouse", pointerId: 1, clientX: 5000, clientY: 5000 });
    expect(place()).toMatchObject({ x: 0, y: 0 });
    fireEvent.pointerMove(layer(), { pointerType: "mouse", pointerId: 1, clientX: -5000, clientY: -5000 });
    const p = place();
    expect(p.x).toBe(Math.round(1000 - 1440 * p.scale));
    expect(p.y).toBe(Math.round(625 - 900 * p.scale));
    fireEvent.pointerUp(layer(), { pointerType: "mouse", pointerId: 1 });
  });

  it("zooms with a pinch about the fingers, from its fitted size", () => {
    render(<DesignView data={data} />);
    // A pinch in from the fitted size goes nowhere: that is the least.
    fireEvent.pointerDown(layer(), { pointerType: "touch", pointerId: 1, clientX: 400, clientY: 300 });
    fireEvent.pointerDown(layer(), { pointerType: "touch", pointerId: 2, clientX: 600, clientY: 300 });
    fireEvent.pointerMove(layer(), { pointerType: "touch", pointerId: 2, clientX: 500, clientY: 300 });
    expect(level()).toBe("69%");
    // Spread to twice the distance: twice the size, the point between the fingers kept.
    fireEvent.pointerMove(layer(), { pointerType: "touch", pointerId: 2, clientX: 800, clientY: 300 });
    expect(level()).toBe("139%");
    // Scaled about where the fingers began, then moved with the point between them.
    expect(place()).toMatchObject({ x: -400, y: -300 });
    fireEvent.pointerUp(layer(), { pointerType: "touch", pointerId: 2 });
    fireEvent.pointerUp(layer(), { pointerType: "touch", pointerId: 1 });
    expect(layer().style.touchAction).toBe("none");
  });

  it("stops the browser's own handling of a two-finger touch and of WebKit's gesture, and zooms by a trackpad's gesture", () => {
    render(<DesignView data={data} />);
    const touches = (n: number) => {
      const e = new Event("touchmove", { bubbles: true, cancelable: true });
      Object.defineProperty(e, "touches", { value: { length: n } });
      layer().dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(touches(1)).toBe(false);
    expect(touches(2)).toBe(true);
    const gesture = (type: string, scale: number) => {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(e, { scale, clientX: 0, clientY: 0 });
      act(() => void layer().dispatchEvent(e));
      return e.defaultPrevented;
    };
    expect(gesture("gesturestart", 1)).toBe(true);
    expect(gesture("gesturechange", 2)).toBe(true);
    expect(level()).toBe("139%");
    expect(gesture("gestureend", 2)).toBe(true);
  });

  it("takes focus as a group named by the board's title, and + and − zoom, the arrows move a zoomed board, and 0 fits", () => {
    render(<DesignView data={data} />);
    expect(layer().tabIndex).toBe(0);
    expect(layer().className).toContain("focus-visible:ring-inset");
    // At its fitted size the arrows are the page's.
    expect(fireEvent.keyDown(layer(), { key: "ArrowDown" })).toBe(true);
    fireEvent.keyDown(layer(), { key: "+" });
    expect(level()).toBe("87%");
    const before = place();
    expect(fireEvent.keyDown(layer(), { key: "ArrowRight" })).toBe(false);
    expect(place().x).toBe(before.x - 48);
    fireEvent.keyDown(layer(), { key: "=" });
    expect(level()).toBe("109%");
    fireEvent.keyDown(layer(), { key: "-" });
    expect(level()).toBe("87%");
    fireEvent.keyDown(layer(), { key: "0" });
    expect(level()).toBe("69%");
    expect(place()).toMatchObject({ x: 0, y: 0 });
  });

  it("follows a frame that changes size: a fitted board refits, and a zoomed one keeps its percentage, held to the new frame", () => {
    render(<DesignView data={data} />);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(level()).toBe("87%");
    // The column narrows: the zoomed board keeps 87%, still covering the frame.
    width = 600;
    act(() => resized.forEach((r) => r()));
    expect(level()).toBe("87%");
    const p = place();
    expect(p.x).toBeGreaterThanOrEqual(Math.round(600 - 1440 * p.scale));
    // It widens past the board's zoom: the new fitted size is the least, so it is fitted again.
    width = 1440;
    act(() => resized.forEach((r) => r()));
    expect(level()).toBe("100%");
    expect(fitButton().hasAttribute("disabled")).toBe(true);
  });

  it("draws no Boards list where the design origin isn't listening, as no board is drawn", () => {
    render(<DesignView data={{ ...data, base: null }} />);
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("group", { name: "Desk" })).toBeNull();
    expect(document.body.textContent).toContain("The design origin is not listening yet");
  });
});

// AFK-11930: full screen gives a board the room it has, so the board fits it
// both ways and sits centred on any axis it doesn't fill; the page fits by width.
describe("a board's fit in the room full screen gives it", () => {
  const box = { w: 1000, h: 500 };
  it("fits a wide board by its width and a tall one by its height, never past its real size", () => {
    expect(fittedScale(box, { w: 1440, h: 400 }, true)).toBeCloseTo(1000 / 1440);
    expect(fittedScale(box, { w: 390, h: 844 }, true)).toBeCloseTo(500 / 844);
    expect(fittedScale(box, { w: 200, h: 100 }, true)).toBe(1);
    // On the page, the width alone, however tall the board.
    expect(fittedScale(box, { w: 390, h: 844 }, false)).toBe(1);
    expect(fittedScale(null, { w: 390, h: 844 }, true)).toBe(1);
  });

  it("centres the board on each axis it doesn't fill, and leaves an axis it fills where it is", () => {
    const tall = { w: 390, h: 844 };
    const s = 500 / 844;
    expect(centred({ scale: s, x: 0, y: 0 }, box, tall)).toEqual({ scale: s, x: (1000 - 390 * s) / 2, y: 0 });
    expect(centred({ scale: 3, x: -40, y: -300 }, box, tall)).toEqual({ scale: 3, x: -40, y: -300 });
    expect(centred({ scale: 2, x: -40, y: -300 }, box, tall)).toEqual({ scale: 2, x: 110, y: -300 });
    expect(centred({ scale: 1, x: 0, y: 0 }, box, { w: 1000, h: 300 })).toEqual({ scale: 1, x: 0, y: 100 });
    expect(centred({ scale: 1, x: 7, y: 7 }, null, tall)).toEqual({ scale: 1, x: 7, y: 7 });
  });
});
