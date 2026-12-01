// @vitest-environment jsdom
//
// AFK-2225. A box that scrolls on its own takes focus and is a named region
// only while its content runs past it, either way.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScrollRegion } from "./ScrollRegion";
import { expectAccessible } from "./test-a11y";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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

  it("reads its size again when what it holds changes", () => {
    const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(160);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
    const { rerender } = render(<ScrollRegion label="Run output">one line</ScrollRegion>);
    expect(screen.queryByRole("region")).toBeNull();
    height.mockReturnValue(900);
    rerender(<ScrollRegion label="Run output">{"many lines\n".repeat(50)}</ScrollRegion>);
    expect(screen.getByRole("region", { name: "Run output" }).tabIndex).toBe(0);
  });

  it("hands its element to a ref the caller holds", () => {
    const ref = { current: null as HTMLElement | null };
    render(<ScrollRegion ref={ref} label="Question">x</ScrollRegion>);
    expect(ref.current?.tagName).toBe("DIV");
  });
});
