// @vitest-environment jsdom
//
// AFK-8427: the shared divider holds the far side's floor at every width. A
// size stored on a wider window, or the starting one, is cut to what the
// container leaves, again whenever it resizes, and only a person's move is
// stored, so the chosen size comes back once there is room.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fit, useSplitter } from "./Splitter";

const SPEC = {
  axis: "x",
  side: "start",
  min: 220,
  max: 640,
  initial: 300,
  storageKey: "test.width",
  otherMin: 360,
  label: "Resize the list",
} as const;

function Split({ wrapped = false }: { wrapped?: boolean }) {
  const { panelRef, separator } = useSplitter(SPEC);
  const panel = <div ref={panelRef} />;
  return (
    <div data-box>
      {wrapped ? <div style={{ display: "contents" }}>{panel}</div> : panel}
      {separator}
    </div>
  );
}

let width = 1000;
let resized: (() => void) | null = null;
beforeEach(() => {
  localStorage.clear();
  width = 1000;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-box") ? width : 0;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(read: () => void) {
        resized = read;
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  resized = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const divider = () => screen.getByRole("separator", { name: "Resize the list" });
const narrow = (w: number) => {
  width = w;
  act(() => resized?.());
};

describe("useSplitter", () => {
  it("cuts a stored size to a narrower container, and stores nothing until a person moves the divider", () => {
    localStorage.setItem("test.width", "640");
    render(<Split />);
    // 1000 wide leaves 640 past the far side's 360.
    expect(divider().getAttribute("aria-valuenow")).toBe("640");
    narrow(768);
    expect(divider().getAttribute("aria-valuenow")).toBe("408");
    expect(localStorage.getItem("test.width")).toBe("640");
    // Wider again, the width chosen comes back.
    narrow(1440);
    expect(divider().getAttribute("aria-valuenow")).toBe("640");
    // A key is a person's move: it starts from the size drawn, and is stored.
    narrow(768);
    fireEvent.keyDown(divider(), { key: "ArrowLeft" });
    expect(divider().getAttribute("aria-valuenow")).toBe("392");
    expect(localStorage.getItem("test.width")).toBe("392");
  });

  it("cuts the starting size too, and keeps its own floor where the container can't hold both", () => {
    width = 600;
    render(<Split />);
    expect(divider().getAttribute("aria-valuenow")).toBe("240");
    expect(localStorage.getItem("test.width")).toBeNull();
    narrow(400);
    expect(divider().getAttribute("aria-valuenow")).toBe("220");
  });

  it("measures past a `display: contents` wrapper, which draws no box", () => {
    render(<Split wrapped />);
    fireEvent.keyDown(divider(), { key: "End" });
    expect(divider().getAttribute("aria-valuenow")).toBe("640");
    narrow(800);
    fireEvent.keyDown(divider(), { key: "End" });
    expect(divider().getAttribute("aria-valuenow")).toBe("440");
  });

  it("fits a size to its bounds and what its container leaves", () => {
    expect(fit(500, SPEC, null)).toBe(500);
    expect(fit(500, SPEC, 0)).toBe(500);
    expect(fit(500, SPEC, 800)).toBe(440);
    expect(fit(100, SPEC, 800)).toBe(220);
    expect(fit(900, SPEC, 2000)).toBe(640);
    expect(fit(500, SPEC, 300)).toBe(220);
  });
});
