// @vitest-environment jsdom
//
// AFK-3548. A C4 view drawn full size in a frame of its own: it opens at the
// frame's width between 80% and 100%, zooms and moves by its controls and
// keys, and a chosen part opens its row beside it. AFK-14969: it tells
// how many shapes a row of its width holds and draws with the count it is
// given, redrawing in place. AFK-14989: the row opens in the Parts panel
// over the frame's right edge on a desk, and in a sheet on a phone.

import { useEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";
import type { C4Opening, C4PartInfo, FrameView } from "./C4Frame";

/** Each chart the stand-in was handed, in order, and whether it was drawn wide. */
const charts: string[] = [];
const wides: boolean[] = [];
/** How the stand-in draws: how wide a chart is, and how long it takes, 0 drawing at once. */
const stand = { widthOf: (_chart: string) => 2000, takes: 0 };

// jsdom can't lay Mermaid out, so the stand-in draws a framed C4 drawing 2000 × 800 with one part, as Mermaid ids it.
vi.mock("./Markdown", () => ({
  default: ({ children }: { children: string }) => <span>{children}</span>,
  MermaidDiagram: ({ chart, onDrawn, wide }: { chart: string; onDrawn?: (svg: SVGSVGElement) => void; wide?: boolean }) => {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
      charts.push(chart);
      wides.push(wide === true);
      const drawn = () => onDrawn?.(ref.current!.querySelector("svg")!);
      if (stand.takes === 0) return drawn();
      const later = setTimeout(drawn, stand.takes);
      return () => clearTimeout(later);
    }, [chart, onDrawn, wide]);
    return (
      <div ref={ref} className="mermaid-diagram">
        <svg id="mermaid-t" aria-roledescription="c4" data-c4-framed="1" viewBox={`0 0 ${stand.widthOf(chart)} 800`}>
          <g id="mermaid-t-web">
            <rect x="10" y="10" width="200" height="100" />
          </g>
        </svg>
      </div>
    );
  },
}));

const { C4Frame, SETTLE_MS, openScale, openTop } = await import("./C4Frame");

/** Every frame's width, which a test moves. */
let width = 1100;
/** The stand-in ResizeObserver's callbacks: jsdom has none, and lays nothing out. */
const watchers = new Set<() => void>();
const resized = () => act(() => watchers.forEach((w) => w()));

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
  (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () => ({ x: 10, y: 10, width: 200, height: 100 }) as DOMRect;
});
beforeEach(() => {
  width = 1100;
  charts.length = 0;
  wides.length = 0;
  stand.widthOf = () => 2000;
  stand.takes = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private read: () => void) {}
      observe() {
        watchers.add(this.read);
      }
      disconnect() {
        watchers.delete(this.read);
      }
    },
  );
});
afterAll(() => {
  // Element's own getters show through again.
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const PARTS = {
  web: { name: "Server", kind: "Container: Next.js", where: "Shop", described: "The back office", evidence: "`image:app/Dockerfile`", calls: ["Postgres, reads and writes"], calledBy: ["Owner, signs in"] },
};

/** A frame as its callers hold it: the count it tells is the count it draws with, and a new count reopens the view. */
function Framed({
  onRow,
  parts = PARTS,
  source = "C4Container",
  told,
  page,
  extra,
  legend,
  grouped,
  opensOn,
}: {
  onRow?: (alias: string) => void;
  parts?: Record<string, C4PartInfo>;
  source?: string;
  told?: string[];
  page?: boolean;
  extra?: React.ReactNode;
  legend?: React.ReactNode;
  grouped?: boolean;
  opensOn?: C4Opening;
}) {
  const [view, setView] = useState<FrameView | null>(null);
  const [shapes, setShapes] = useState<number | null>(null);
  const onShapes = (n: number, full: boolean) => {
    told?.push(`${n}${full ? " full" : ""}`);
    if (n !== shapes) setView(null);
    setShapes(n);
  };
  return (
    <C4Frame
      source={source}
      label="Containers view"
      name="Diagram"
      view={view}
      onView={setView}
      parts={parts}
      onRow={onRow}
      head={<span>Containers</span>}
      shapes={shapes}
      onShapes={onShapes}
      page={page}
      extra={extra}
      legend={legend}
      grouped={grouped}
      opensOn={opensOn}
    />
  );
}

const layer = () => screen.getByRole("region", { name: "Diagram" }).firstElementChild as HTMLElement;

describe("where a view opens", () => {
  it("opens at the frame's width on a desk, never below 80% nor past 100%, and at 80% on a phone", () => {
    expect(openScale(1100, 1188, false)).toBeCloseTo(0.926, 3);
    expect(openScale(1100, 400, false)).toBe(1);
    expect(openScale(600, 1904, false)).toBe(0.8);
    expect(openScale(358, 1188, true)).toBe(0.8);
  });
});

/** An element whose box the test sets, as jsdom lays nothing out. */
function placed<T extends Element>(el: T, top: number): T {
  el.getBoundingClientRect = () => ({ top, left: 0, right: 0, bottom: top, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
  return el;
}

describe("where a grouped view opens (AFK-14988)", () => {
  const NS = "http://www.w3.org/2000/svg";
  /** A drawing with the product as a part, `mermaid-g-shop`, and as a boundary labelled Shop, each 400px down. */
  function drawing(): SVGSVGElement {
    const svg = placed(document.createElementNS(NS, "svg"), 0);
    svg.id = "mermaid-g";
    const part = placed(document.createElementNS(NS, "g"), 400);
    part.id = "mermaid-g-shop";
    // A part's box named as the product is, higher up, which is never the boundary.
    const named = document.createElementNS(NS, "g");
    const box = placed(document.createElementNS(NS, "rect"), 100);
    const name = document.createElementNS(NS, "text");
    name.textContent = "Shop";
    named.append(box, name);
    const group = document.createElementNS(NS, "g");
    const outline = placed(document.createElementNS(NS, "rect"), 400);
    outline.setAttribute("stroke-dasharray", "7.0,7.0");
    const text = document.createElementNS(NS, "text");
    text.textContent = "Shop";
    group.append(outline, text);
    svg.append(part, named, group);
    return svg;
  }

  it("opens with the product's part or boundary 16px below the frame's top, at the zoom it opens at", () => {
    const svg = drawing();
    expect(openTop(svg, { part: "shop" }, 0.8, true)).toBe(16 - 320);
    expect(openTop(svg, { boundary: "Shop" }, 0.8, true)).toBe(16 - 320);
  });

  it("opens with a deployment node 16px below the frame's top, never on a part's name of the same words (AFK-14990)", () => {
    const svg = placed(document.createElementNS(NS, "svg"), 0);
    svg.id = "mermaid-d";
    // A part named as the node, higher up: Mermaid draws its name in a group inside the part's own.
    const part = document.createElementNS(NS, "g");
    part.id = "mermaid-d-bus";
    const inner = document.createElementNS(NS, "g");
    const box = placed(document.createElementNS(NS, "rect"), 100);
    const name = document.createElementNS(NS, "text");
    name.textContent = "Harbour Street";
    inner.append(box, name);
    part.append(inner);
    // The node, its outline solid and its group with no id.
    const node = document.createElementNS(NS, "g");
    const outline = placed(document.createElementNS(NS, "rect"), 500);
    const label = document.createElementNS(NS, "text");
    label.textContent = "Harbour Street";
    node.append(outline, label);
    svg.append(part, node);
    expect(openTop(svg, { node: "Harbour Street" }, 0.8, true)).toBe(16 - 400);
    expect(openTop(svg, { node: "Old Mill" }, 0.8, true)).toBe(0);
  });

  it("opens at the top where the drawing fits the frame's height, the product is near the top already, or nothing names it", () => {
    const svg = drawing();
    const tops = () => [
      openTop(svg, { part: "shop" }, 0.8, false),
      openTop(svg, { boundary: "Elsewhere" }, 0.8, true),
      openTop(svg, { part: "nothing" }, 0.8, true),
      openTop(svg, undefined, 0.8, true),
      openTop(null, { part: "shop" }, 0.8, true),
    ];
    expect(tops()).toEqual([0, 0, 0, 0, 0]);
    placed(svg.querySelector("g")!, 10);
    expect(openTop(svg, { part: "shop" }, 0.8, true)).toBe(0);
  });

  it("draws a grouped source one boundary a row at four shapes, and opens on the part it is given", () => {
    const box = SVGElement.prototype.getBoundingClientRect;
    SVGElement.prototype.getBoundingClientRect = function (this: SVGElement) {
      return { top: this.id === "mermaid-t-web" ? 400 : 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    try {
      render(<Framed grouped opensOn={{ part: "web" }} />);
      expect(charts).toEqual(['C4Container\n  UpdateLayoutConfig($c4ShapeInRow="4", $c4BoundaryInRow="1")\n']);
      // 2000 × 800 at 80% is taller than the frame's 600px, so the part 400px down opens 16px below its top.
      expect(layer().style.transform).toBe("translate(0px, -304px) scale(0.8)");
      cleanup();
      // In a frame 700px tall the drawing's 640px fit, so it opens at its top.
      Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 700 });
      render(<Framed grouped opensOn={{ part: "web" }} />);
      expect(layer().style.transform).toBe("translate(0px, 0px) scale(0.8)");
    } finally {
      SVGElement.prototype.getBoundingClientRect = box;
      Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
    }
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
    // Its own bounds, through the arithmetic it shares with a design's board (AFK-11928): + stops at 400%.
    for (let i = 0; i < 12; i++) fireEvent.click(screen.getAllByRole("button", { name: "Zoom in" })[0]);
    expect(zoom.textContent).toBe("400%");
    await expectAccessible(document.body, "C4Frame");
  });

  // The popover this replaced was a dialog named for the part, beside it; the panel is the frame's own, so none opens (AFK-14989).
  it("opens a chosen part's row in the Parts panel over the frame's right edge, with its lines both ways, and Escape and Close put it away", async () => {
    const rows: string[] = [];
    render(<Framed onRow={(alias) => rows.push(alias)} />);
    const part = screen.getByRole("button", { name: "Server" });
    act(() => part.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const panel = screen.getByRole("complementary", { name: "Parts" });
    expect(screen.getByRole("region", { name: "Diagram" }).contains(panel)).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Server" })).toBeNull();
    // 360px, since 45% of 1,100 is more, with the overview left of it.
    expect(panel.style.width).toBe("360px");
    expect(document.querySelector<HTMLElement>(".c4-overview")!.style.right).toBe("368px");
    expect(within(panel).getByRole("heading", { level: 2, name: "Server" })).toBeTruthy();
    // Chosen, then its name, kind and place, description and what shows it exists, in that order.
    expect(panel.textContent).toMatch(/Chosen\s*Server\s*Container: Next\.js · in Shop\s*The back office[\s\S]*What shows it exists/);
    expect(within(panel).getByRole("heading", { name: "Its lines · 1 out, 1 in" })).toBeTruthy();
    const listUnder = (name: string) => within(panel).getByRole("heading", { name }).nextElementSibling!.textContent;
    expect(listUnder("It calls")).toBe("Postgres, reads and writes");
    expect(listUnder("It is called by")).toBe("Owner, signs in");
    expect(part.classList.contains("c4-chosen")).toBe(true);
    await expectAccessible(document.body, "C4Frame chosen");
    fireEvent.click(within(panel).getByRole("button", { name: "Row in the parts" }));
    expect(rows).toEqual(["web"]);
    expect(screen.queryByRole("complementary", { name: "Parts" })).toBeNull();
    act(() => part.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(screen.getByRole("complementary", { name: "Parts" })).toBeTruthy();
    fireEvent.keyDown(part, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Parts" })).toBeNull();
    expect(part.classList.contains("c4-chosen")).toBe(false);
    act(() => part.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    fireEvent.click(within(screen.getByRole("complementary", { name: "Parts" })).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("complementary", { name: "Parts" })).toBeNull();
    expect(document.activeElement).toBe(part);
  });

  it("links a chosen part to no row where the drawing has no table, and leaves a part a change removes unlinked", () => {
    const { unmount } = render(<Framed />);
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(within(screen.getByRole("complementary", { name: "Parts" })).queryByRole("button", { name: "Row in the parts" })).toBeNull();
    unmount();
    render(<Framed onRow={() => {}} parts={{ web: { ...PARTS.web, row: false } }} />);
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(within(screen.getByRole("complementary", { name: "Parts" })).queryByRole("button", { name: "Row in the parts" })).toBeNull();
  });

  it("is 45% of a frame narrower than 800px", () => {
    width = 700;
    render(<Framed />);
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(screen.getByRole("complementary", { name: "Parts" }).style.width).toBe("315px");
  });

  it("opens from Parts with every part listed, finds by name or kind, and choosing one chooses it; Parts again puts it away", () => {
    render(<Framed parts={{ ...PARTS, db: { name: "Postgres", kind: "Container: Postgres database", calls: [], calledBy: ["Server, reads and writes"] } }} />);
    const toggle = screen.getByRole("button", { name: "Parts" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const panel = screen.getByRole("complementary", { name: "Parts" });
    const find = within(panel).getByRole("searchbox", { name: "Find a part" });
    expect(document.activeElement).toBe(find);
    const listed = () => within(panel).queryAllByRole("listitem").map((li) => li.textContent);
    expect(listed()).toEqual(["ServerContainer: Next.js", "PostgresContainer: Postgres database"]);
    fireEvent.change(find, { target: { value: "DATABASE" } });
    expect(listed()).toEqual(["PostgresContainer: Postgres database"]);
    fireEvent.change(find, { target: { value: "serv" } });
    expect(listed()).toEqual(["ServerContainer: Next.js"]);
    fireEvent.change(find, { target: { value: "nothing like it" } });
    expect(panel.textContent).toContain("No part matches.");
    fireEvent.change(find, { target: { value: "serv" } });
    // A pointer's press focuses the list's button, as a browser does, before the click.
    const listedServer = within(panel).getByRole("button", { name: /^Server/ });
    listedServer.focus();
    fireEvent.click(listedServer);
    expect(within(panel).getByRole("heading", { level: 2, name: "Server" })).toBeTruthy();
    expect((find as HTMLInputElement).value).toBe("");
    // Focus stays in the panel once the list's button goes, so Escape still puts it away.
    expect(document.activeElement).toBe(find);
    expect(screen.getByRole("button", { name: "Server" }).classList.contains("c4-chosen")).toBe(true);
    // Words searched with a part chosen list the parts again in its place.
    fireEvent.change(find, { target: { value: "post" } });
    expect(listed()).toEqual(["PostgresContainer: Postgres database"]);
    fireEvent.click(toggle);
    expect(screen.queryByRole("complementary", { name: "Parts" })).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("leaves keys typed in Find a part to it, never zooming or moving the drawing", () => {
    render(<Framed />);
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    const zoom = screen.getByRole("status", { name: "Zoom level" }).textContent;
    const before = layer().style.transform;
    const find = screen.getByRole("searchbox", { name: "Find a part" });
    for (const key of ["-", "+", "ArrowLeft"]) fireEvent.keyDown(find, { key });
    expect(screen.getByRole("status", { name: "Zoom level" }).textContent).toBe(zoom);
    expect(layer().style.transform).toBe(before);
    fireEvent.keyDown(find, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Parts" })).toBeNull();
    // No part was chosen, so focus goes back to the drawing.
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Diagram" }));
  });

  it("moves a part the panel would hide into what is left in sight, and leaves one in sight where it is", () => {
    // The part sits at 900 to 1,000 of the frame's 1,100, under the 360px panel.
    let left = 900;
    // On SVGElement and HTMLElement each, since another case leaves a getBoundingClientRect of SVGElement's own.
    const rectOf = function (this: Element) {
      if (this.id === "mermaid-t-web") return { left, right: left + 100, top: 100, bottom: 200, width: 100, height: 100 } as DOMRect;
      return { left: 0, right: 1100, top: 0, bottom: 600, width: 1100, height: 600 } as DOMRect;
    };
    const rects = [vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockImplementation(rectOf), vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(rectOf)];
    render(<Framed />);
    const before = layer().style.transform;
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    // Its middle, 950 across and 150 down, goes to the middle of the 740 × 600 left of the panel, 370 and 300.
    expect(before).toContain("translate(0px, 0px)");
    expect(layer().style.transform).toBe(before.replace("translate(0px, 0px)", "translate(-580px, 150px)"));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    left = 100;
    const still = layer().style.transform;
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(layer().style.transform).toBe(still);
    for (const r of rects) r.mockRestore();
  });

  it("cuts a long description to four lines, and More shows it whole", () => {
    const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("line-clamp-4") ? 900 : 0;
    });
    render(<Framed />);
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const described = screen.getByText("The back office");
    expect(described.className).toContain("line-clamp-4");
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(described.className).not.toContain("line-clamp-4");
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
    tall.mockRestore();
  });

  it("opens a phone's chosen part in a sheet that lists its lines both ways, with no Parts panel", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(<Framed />);
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const sheet = screen.getByRole("dialog", { name: "Server" });
    expect(within(sheet).getByRole("heading", { name: "It calls" }).nextElementSibling!.textContent).toBe("Postgres, reads and writes");
    expect(within(sheet).getByRole("heading", { name: "It is called by" }).nextElementSibling!.textContent).toBe("Owner, signs in");
    expect(screen.queryByRole("complementary", { name: "Parts" })).toBeNull();
  });

  it("links a phone's sheet to the part's row where it has one", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const rows: string[] = [];
    const { unmount } = render(<Framed onRow={(alias) => rows.push(alias)} />);
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Server" })).getByRole("button", { name: "Row in the parts" }));
    expect(rows).toEqual(["web"]);
    unmount();
    render(<Framed onRow={(alias) => rows.push(alias)} parts={{ web: { ...PARTS.web, row: false } }} />);
    act(() => screen.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(within(screen.getByRole("dialog", { name: "Server" })).queryByRole("button", { name: "Row in the parts" })).toBeNull();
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

describe("how many shapes it draws in a row (AFK-14969)", () => {
  it("tells its width's count at once and draws with it, and a new width's only once it keeps still", () => {
    vi.useFakeTimers();
    width = 1500;
    const told: string[] = [];
    render(<Framed told={told} />);
    expect(told).toEqual(["5"]);
    expect(charts).toEqual(['C4Container\n  UpdateLayoutConfig($c4ShapeInRow="5", $c4BoundaryInRow="1")\n']);
    // A drag: each width a moment, none kept still long enough to tell.
    for (const w of [1700, 1800, 1900]) {
      width = w;
      resized();
      act(() => vi.advanceTimersByTime(SETTLE_MS - 1));
    }
    expect(told).toEqual(["5"]);
    act(() => vi.advanceTimersByTime(1));
    expect(told).toEqual(["5", "7"]);
    expect(charts.at(-1)).toContain('$c4ShapeInRow="7"');
    // Past four a row, Mermaid is told to wrap at the count alone, never the screen.
    expect(wides).toEqual([true, true]);
    // Back within five's width before it settles: nothing is told, and nothing redrawn.
    width = 1600;
    resized();
    width = 1500;
    resized();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(told).toEqual(["5", "7", "5"]);
    expect(charts).toHaveLength(3);
  });

  it("reopens at the new drawing's width, never the last one's", () => {
    vi.useFakeTimers();
    render(<Framed />);
    const zoom = screen.getByRole("status", { name: "Zoom level" });
    expect(zoom.textContent).toBe("80%");
    act(() => fireEvent.click(screen.getAllByRole("button", { name: "Zoom in" })[0]));
    expect(zoom.textContent).toBe("100%");
    width = 1900;
    resized();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(charts.at(-1)).toContain('$c4ShapeInRow="7"');
    // The stand-in draws 2000 wide whatever the count, so 1,900 opens at 95%.
    expect(zoom.textContent).toBe("95%");
  });

  it("tells and draws nothing while it has no width, as a hidden Before or After", () => {
    width = 0;
    const told: string[] = [];
    render(<Framed told={told} />);
    expect(told).toEqual([]);
    expect(charts).toEqual([]);
    expect(screen.getByRole("region", { name: "Diagram" }).querySelector(".mermaid-diagram")).toBeNull();
  });

  it("says whether it is in Full screen, and stays there when its source changes", () => {
    vi.useFakeTimers();
    const told: string[] = [];
    const { rerender } = render(<Framed told={told} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Full screen" })[0]);
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(told).toEqual(["4", "4 full"]);
    rerender(<Framed told={told} source="C4Context" />);
    expect(screen.getByRole("dialog", { name: "Containers view, full screen" })).toBeTruthy();
    expect(charts.at(-1)).toMatch(/^C4Context\n/);
  });

  it("keeps a source's own layout", () => {
    const own = 'C4Context\n  UpdateLayoutConfig($c4ShapeInRow="2", $c4BoundaryInRow="1")\n';
    render(<Framed source={own} />);
    expect(charts).toEqual([own]);
  });

  it("opens a redrawn view at its own drawing's width, never the last drawing's while the next one draws", () => {
    vi.useFakeTimers();
    stand.widthOf = (chart) => (chart.includes('"7"') ? 2500 : 1000);
    stand.takes = 50;
    render(<Framed />);
    act(() => vi.advanceTimersByTime(50));
    const zoom = screen.getByRole("status", { name: "Zoom level" });
    expect(zoom.textContent).toBe("100%");
    width = 1900;
    resized();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    // The new drawing is still drawing: nothing is shown where it will sit.
    expect(layer().className).toContain("invisible");
    act(() => vi.advanceTimersByTime(50));
    // 1,900 of 2,500 is 76%, held to 80%; the last drawing's 1,000 would have opened it at 100%.
    expect(zoom.textContent).toBe("80%");
    expect(layer().className).not.toContain("invisible");
  });

  it("hides the drawing while the next view draws where the caller placed it, and puts a chosen part away", () => {
    vi.useFakeTimers();
    stand.takes = 50;
    function Placed({ source }: { source: string }) {
      const [view, setView] = useState<FrameView | null>({ scale: 1, x: 0, y: 0 });
      return <C4Frame source={source} label="Containers view" name="Diagram" view={view} onView={setView} parts={PARTS} shapes={4} onShapes={() => {}} />;
    }
    const { rerender } = render(<Placed source="C4Container" />);
    act(() => vi.advanceTimersByTime(50));
    expect(layer().className).not.toContain("invisible");
    const part = screen.getByRole("button", { name: "Server" });
    act(() => part.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(screen.getByRole("heading", { level: 2, name: "Server" })).toBeTruthy();
    rerender(<Placed source="C4Context" />);
    expect(layer().className).toContain("invisible");
    expect(screen.queryByRole("heading", { level: 2, name: "Server" })).toBeNull();
    act(() => vi.advanceTimersByTime(50));
    expect(layer().className).not.toContain("invisible");
  });
});

describe("the Architect page's own frame (AFK-14987)", () => {
  /** What a toolbar row needs, as its controls show: jsdom lays nothing out. */
  const need = (el: HTMLElement) =>
    400 +
    (el.textContent?.includes("Fit the width") ? 150 : 0) +
    (el.closest("[data-fold-counts]") ? 0 : 100) +
    (el.textContent?.includes("Place") ? 80 : 0);
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        return need(this as HTMLElement);
      },
    });
  });
  afterAll(() => {
    delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
  });
  /** The toolbar's zoom group, ahead of the one a phone draws in the frame. */
  const zoom = () => screen.getAllByRole("group", { name: "Zoom" })[0];
  const toolbar = () => zoom().closest("[class*='sticky']") as HTMLElement;
  const firstRow = () => zoom().parentElement!.parentElement!;

  it("runs to the foot of the page's scroll box, and keeps a height of its own where there is none", () => {
    render(
      <div data-page-scroll="">
        <Framed page />
      </div>,
    );
    const frame = screen.getByRole("region", { name: "Diagram" });
    expect(frame.parentElement!.style.height).toBe("600px");
    expect(frame.className).toContain("lg:flex-1");
    expect(frame.className).toContain("mx-4");
    cleanup();
    render(<Framed page />);
    const alone = screen.getByRole("region", { name: "Diagram" });
    expect(alone.parentElement!.style.height).toBe("");
    expect(alone.className).toContain("lg:h-[calc(100dvh-10rem)]");
  });

  it("sticks its toolbar at the top while the drawing shows, and puts the key in the frame's lower left", () => {
    render(<Framed page legend={<span>Outside Fixture shop</span>} />);
    expect(toolbar().className).toContain("lg:top-0");
    const key = screen.getByText("Outside Fixture shop");
    expect(screen.getByRole("region", { name: "Diagram" }).contains(key)).toBe(true);
    expect(key.parentElement!.className).toContain("bottom-2 left-2");
  });

  it("folds one step at a time while its row runs past its width, and unfolds when it widens", () => {
    width = 1100;
    render(<Framed page extra={<button type="button">Place</button>} />);
    // At its width it all fits: the counts, the zoom level and Fit the width in words, Place beside the views.
    expect(toolbar().hasAttribute("data-fold-counts")).toBe(false);
    expect(screen.getByRole("button", { name: "Fit the width" }).textContent).toBe("Fit the width");
    expect(firstRow().contains(screen.getByRole("button", { name: "Place" }))).toBe(true);
    // 630 needs only the counts hidden: it stops at the first step that fits.
    width = 630;
    resized();
    expect(toolbar().hasAttribute("data-fold-counts")).toBe(true);
    expect(screen.getByRole("button", { name: "Fit the width" }).textContent).toBe("Fit the width");
    expect(screen.getByLabelText("Zoom level").className).not.toContain("hidden");
    // 600 needs the counts hidden, then Fit the width as its icon and the zoom level gone.
    width = 600;
    resized();
    expect(toolbar().hasAttribute("data-fold-counts")).toBe(true);
    expect(screen.getByRole("button", { name: "Fit the width" }).textContent).toBe("");
    expect(screen.getByLabelText("Zoom level").className).toContain("hidden");
    expect(firstRow().contains(screen.getByRole("button", { name: "Place" }))).toBe(true);
    // 450 needs Place on a second row too.
    width = 450;
    resized();
    expect(firstRow().contains(screen.getByRole("button", { name: "Place" }))).toBe(false);
    expect(toolbar().contains(screen.getByRole("button", { name: "Place" }))).toBe(true);
    // Wide again, it starts from one row in full.
    width = 1100;
    resized();
    expect(toolbar().hasAttribute("data-fold-counts")).toBe(false);
    expect(screen.getByRole("button", { name: "Fit the width" }).textContent).toBe("Fit the width");
    expect(firstRow().contains(screen.getByRole("button", { name: "Place" }))).toBe(true);
  });

  it("folds nothing off the page, and shows the same toolbar in Full screen", () => {
    width = 630;
    render(<Framed />);
    expect(screen.getByRole("button", { name: "Fit the width" }).textContent).toBe("Fit the width");
    cleanup();
    width = 1100;
    render(<Framed page />);
    fireEvent.click(screen.getAllByRole("button", { name: "Full screen" })[0]);
    const dialog = screen.getByRole("dialog", { name: "Containers view, full screen" });
    for (const name of ["Zoom out", "Zoom in", "Fit the width", "Leave full screen"]) expect(dialog.querySelector(`[aria-label="${name}"], button`)).toBeTruthy();
    expect(dialog.textContent).toContain("Containers");
    expect(dialog.textContent).toContain("Fit the width");
  });
});
