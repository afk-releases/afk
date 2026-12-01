// @vitest-environment jsdom
//
// AFK-3548. A C4 view drawn full size in a frame of its own: it opens at the
// frame's width between 80% and 100%, zooms and moves by its controls and
// keys, and a chosen part opens its row beside it.

import { useEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";
import type { FrameView } from "./C4Frame";

// jsdom can't lay Mermaid out, so the stand-in draws a framed C4 drawing 2000 × 800 with one part, as Mermaid ids it.
vi.mock("./Markdown", () => ({
  default: ({ children }: { children: string }) => <span>{children}</span>,
  MermaidDiagram: ({ onDrawn }: { onDrawn?: (svg: SVGSVGElement) => void }) => {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
      onDrawn?.(ref.current!.querySelector("svg")!);
    }, [onDrawn]);
    return (
      <div ref={ref} className="mermaid-diagram">
        <svg id="mermaid-t" aria-roledescription="c4" data-c4-framed="1" viewBox="0 0 2000 800">
          <g id="mermaid-t-web">
            <rect x="10" y="10" width="200" height="100" />
          </g>
        </svg>
      </div>
    );
  },
}));

const { C4Frame, clampView, openScale, zoomAt } = await import("./C4Frame");

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1100 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
  (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () => ({ x: 10, y: 10, width: 200, height: 100 }) as DOMRect;
});
afterAll(() => {
  // Element's own getters show through again.
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
afterEach(cleanup);

const PARTS = {
  web: { name: "Server", kind: "Container: Next.js", where: "Shop", described: "The back office", evidence: "`image:app/Dockerfile`", lines: ["Postgres, reads and writes"] },
};

function Framed({ onRow }: { onRow?: (alias: string) => void }) {
  const [view, setView] = useState<FrameView | null>(null);
  return (
    <C4Frame source="C4Container" label="Containers view" name="Diagram" view={view} onView={setView} parts={PARTS} onRow={onRow} head={<span>Containers</span>} />
  );
}

const layer = () => screen.getByRole("region", { name: "Diagram" }).firstElementChild as HTMLElement;

describe("where a view opens and how it zooms", () => {
  it("opens at the frame's width on a desk, never below 80% nor past 100%, and at 80% on a phone", () => {
    expect(openScale(1100, 1188, false)).toBeCloseTo(0.926, 3);
    expect(openScale(1100, 400, false)).toBe(1);
    expect(openScale(600, 1904, false)).toBe(0.8);
    expect(openScale(358, 1188, true)).toBe(0.8);
  });

  it("zooms about a point, keeping what is under it there, and keeps the drawing within reach", () => {
    const z = zoomAt({ scale: 1, x: 0, y: 0 }, 2, 100, 50);
    expect(z).toEqual({ scale: 2, x: -100, y: -50 });
    expect(zoomAt({ scale: 1, x: 0, y: 0 }, 99, 0, 0).scale).toBe(4);
    expect(clampView({ scale: 1, x: -5000, y: 400 }, { w: 1000, h: 600 }, { w: 2000, h: 800 })).toEqual({ scale: 1, x: -1500, y: 300 });
  });
});

describe("a C4 view in its frame", () => {
  it("opens at 80% when the frame is narrower, and −, +, Fit the width and the arrow keys move it", async () => {
    render(<Framed />);
    const zoom = screen.getByRole("status", { name: "Zoom level" });
    expect(zoom.textContent).toBe("80%");
    fireEvent.click(screen.getAllByRole("button", { name: "Zoom in" })[0]);
    expect(zoom.textContent).toBe("100%");
    fireEvent.click(screen.getAllByRole("button", { name: "Zoom out" })[0]);
    expect(zoom.textContent).toBe("80%");
    fireEvent.click(screen.getByRole("button", { name: "Fit the width" }));
    expect(zoom.textContent).toBe("55%");
    const before = layer().style.transform;
    fireEvent.keyDown(screen.getByRole("region", { name: "Diagram" }), { key: "ArrowRight" });
    expect(layer().style.transform).not.toBe(before);
    fireEvent.keyDown(screen.getByRole("region", { name: "Diagram" }), { key: "+" });
    expect(zoom.textContent).toBe("69%");
    await expectAccessible(document.body, "C4Frame");
  });

  it("makes each part a button whose popover says its row and links to it, and Escape puts it away", async () => {
    const onRow = vi.fn();
    render(<Framed onRow={onRow} />);
    const part = screen.getByRole("button", { name: "Server" });
    act(() => part.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const popover = screen.getByRole("dialog", { name: "Server" });
    expect(popover.textContent).toContain("Container: Next.js · in Shop");
    expect(popover.textContent).toContain("The back office");
    expect(part.classList.contains("c4-chosen")).toBe(true);
    await expectAccessible(document.body, "C4Frame chosen");
    fireEvent.click(screen.getByRole("button", { name: "Row in the parts" }));
    expect(onRow).toHaveBeenCalledWith("web");
    expect(screen.queryByRole("dialog", { name: "Server" })).toBeNull();
    act(() => part.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(screen.getByRole("dialog", { name: "Server" })).toBeTruthy();
    fireEvent.keyDown(part, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Server" })).toBeNull();
  });

  it("keeps Tab inside Full screen, makes the page beneath inert, and Escape from its own button leaves it, focus back on Full screen", () => {
    // jsdom lays nothing out, so every control counts as shown.
    const rects = vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    render(
      <>
        <button type="button">Behind</button>
        <Framed />
      </>,
    );
    // The desk's, in the toolbar; the phone's sits on the drawing.
    const open = screen.getAllByRole("button", { name: "Full screen" })[0];
    open.focus();
    fireEvent.click(open);
    const dialog = screen.getByRole("dialog", { name: "Containers view, full screen" });
    expect((screen.getByRole("button", { name: "Behind", hidden: true }) as HTMLElement).inert).toBe(true);
    const last = screen.getByRole("region", { name: "Diagram" }).querySelector<HTMLElement>(".c4-part")!;
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(last);
    const zoomIn = screen.getAllByRole("button", { name: "Zoom in" })[0];
    zoomIn.focus();
    fireEvent.keyDown(zoomIn, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Containers view, full screen" })).toBeNull();
    expect((screen.getByRole("button", { name: "Behind" }) as HTMLElement).inert).toBe(false);
    expect(document.activeElement).toBe(open);
    rects.mockRestore();
  });

  it("shows the drawing alone in Full screen, and Escape leaves it", () => {
    render(<Framed />);
    fireEvent.click(screen.getAllByRole("button", { name: "Full screen" })[0]);
    expect(screen.getByRole("dialog", { name: "Containers view, full screen" })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("region", { name: "Diagram" }), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Containers view, full screen" })).toBeNull();
  });
});
