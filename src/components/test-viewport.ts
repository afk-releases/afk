import { vi } from "vitest";

/**
 * Layout enough for jsdom, which has none, to mount a windowed list (virtua,
 * AFK-725). A ResizeObserver reads every scroller (an `overflow-y-auto`
 * element) as `height` tall and everything else as a 40px row, at once —
 * inside the layout effect that asked; and every element has an
 * `offsetParent`, which virtua checks before it trusts a row's measurement
 * and shows the row. So a list mounts about `height / 40` rows plus its
 * buffer, a tick after it first renders. Undone by `vi.unstubAllGlobals()`
 * and `vi.restoreAllMocks()`.
 */
export function stubViewport(height = 800): void {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const scroller = target.classList.contains("overflow-y-auto");
        const entry = {
          target,
          contentRect: { width: 400, height: scroller ? height : 40 },
        } as unknown as ResizeObserverEntry;
        this.callback([entry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.parentElement;
  });
}
