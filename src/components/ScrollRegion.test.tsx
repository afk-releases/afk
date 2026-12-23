// @vitest-environment jsdom
//
// AFK-2225. A box that scrolls on its own takes focus and is a named region
// only while its content runs past it, either way.

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScrollRegion } from "./ScrollRegion";
import { expectAccessible } from "./test-a11y";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * A ResizeObserver the test resizes by hand: jsdom has none. The regions on
 * a page share one observer, made at the first region's mount, so every
 * test reads the one this file made first.
 */
const resizes = { watched: new Set<Element>(), heard: (() => {}) as ResizeObserverCallback };
function fakeResizeObserver() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) {
        resizes.heard = cb;
      }
      observe(t: Element) {
        resizes.watched.add(t);
      }
      unobserve(t: Element) {
        resizes.watched.delete(t);
      }
      disconnect() {}
    },
  );
  return {
    watched: resizes.watched,
    fire: (target: Element) => resizes.heard([{ target } as ResizeObserverEntry], {} as ResizeObserver),
  };
}

function tall(scrollHeight: number) {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(scrollHeight);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
}

describe("ScrollRegion", () => {
  it("takes focus and is a named region while its content is taller than it", async () => {
    tall(400);
    const { container } = render(<ScrollRegion as="pre" label="Install log" className="max-h-40 overflow-y-auto">{"line\n".repeat(40)}</ScrollRegion>);
    const region = screen.getByRole("region", { name: "Install log" });
    expect(region.tagName).toBe("PRE");
    expect(region.tabIndex).toBe(0);
    expect(region.className).toContain("focus-visible:outline-3");
    await expectAccessible(container, "ScrollRegion scrolling");
  });

  it("is neither while its content fits", () => {
    tall(160);
    const { container } = render(<ScrollRegion label="Install log">short</ScrollRegion>);
    expect(screen.queryByRole("region")).toBeNull();
    expect(container.firstElementChild?.hasAttribute("tabindex")).toBe(false);
    expect(container.firstElementChild?.hasAttribute("aria-label")).toBe(false);
  });

  it("reads its size again when it or a child is resized", () => {
    const resize = fakeResizeObserver();
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(160);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
    render(<ScrollRegion label="Run output"><p>one line</p></ScrollRegion>);
    expect(screen.queryByRole("region")).toBeNull();
    height.mockReturnValue(900);
    act(() => resize.fire(document.querySelector("p")!));
    expect(screen.getByRole("region", { name: "Run output" }).tabIndex).toBe(0);
  });

  // AFK-14902: a read forces a layout, and a long transcript rendered once a
  // frame paid it every frame. Its size is read on a resize, never on a render.
  it("reads nothing on a render that resizes nothing", () => {
    fakeResizeObserver();
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(160);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
    const { rerender } = render(<ScrollRegion label="Transcript"><div>one row</div></ScrollRegion>);
    height.mockReturnValue(900);
    rerender(<ScrollRegion label="Transcript"><div>one row, grown</div></ScrollRegion>);
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("watches a child added after it mounts, and lets go of one taken out", async () => {
    const resize = fakeResizeObserver();
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(160);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
    const { rerender } = render(<ScrollRegion label="Log"><p>first</p></ScrollRegion>);
    rerender(<ScrollRegion label="Log"><p>first</p><p id="later">later</p></ScrollRegion>);
    await act(async () => {});
    const later = document.getElementById("later")!;
    expect(resize.watched.has(later)).toBe(true);
    height.mockReturnValue(900);
    act(() => resize.fire(later));
    expect(screen.getByRole("region", { name: "Log" })).toBeTruthy();
    rerender(<ScrollRegion label="Log"><p>first</p></ScrollRegion>);
    await act(async () => {});
    expect(resize.watched.has(later)).toBe(false);
  });

  it("reads a code block again when its text changes, since a line can run past its edge with no box resized", async () => {
    fakeResizeObserver();
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(40);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
    const width = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    const { rerender } = render(<ScrollRegion as="pre" label="Code"><code>short</code></ScrollRegion>);
    expect(screen.queryByRole("region")).toBeNull();
    width.mockReturnValue(900);
    rerender(<ScrollRegion as="pre" label="Code"><code>{"a line that runs on ".repeat(20)}</code></ScrollRegion>);
    await act(async () => {});
    expect(screen.getByRole("region", { name: "Code" }).tagName).toBe("PRE");
  });

  it("hands its element to a ref the caller holds", () => {
    const ref = { current: null as HTMLElement | null };
    render(<ScrollRegion ref={ref} label="Question">x</ScrollRegion>);
    expect(ref.current?.tagName).toBe("DIV");
  });
});
