// @vitest-environment jsdom
//
// AFK-14990. Place on the Architect page's Deployment view: a menu of All
// places and each place with its count, one place drawn grouped at the
// frame's count, and the choice kept across a view switch and in full screen.

import { useEffect, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

/** The chart the drawing's frame was last handed. */
let drawn = "";

// jsdom can't lay Mermaid out: the stand-in records the chart its frame hands it.
vi.mock("./Markdown", () => ({
  default: ({ children }: { children: string }) => <span>{children}</span>,
  MermaidDiagram: function Stand({ chart, onDrawn }: { chart: string; onDrawn?: (svg: SVGSVGElement) => void }) {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
      drawn = chart;
      onDrawn?.(ref.current!.querySelector("svg")!);
    }, [chart, onDrawn]);
    // Each node's outline and label, as Mermaid draws a node: a group with no id.
    const nodes = [...chart.matchAll(/Deployment_Node\(\w+, "([^"]+)"/g)].map((m) => m[1]);
    return (
      <div ref={ref} className="mermaid-diagram">
        <svg aria-roledescription="c4" data-c4-framed="1" viewBox="0 0 1200 800">
          {nodes.map((n) => (
            <g key={n}>
              <rect />
              <text>{n}</text>
            </g>
          ))}
        </svg>
      </div>
    );
  },
}));

const { ArchitectureDrawing } = await import("./ArchitectureViews");

beforeAll(() => {
  // A frame on the page is 1,100px wide, which holds four shapes a row.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1100 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
});
afterAll(() => {
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
beforeEach(() => {
  drawn = "";
  // Each frame tells its width as it is observed.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private read: (entries: unknown[]) => void) {}
      observe() {
        this.read([]);
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CONTAINERS = ["## Containers", "```mermaid", "C4Container", '  Container(web, "Web app", "Next.js", "the till")', "```"].join("\n");
const DEPLOYMENT = [
  "## Deployment",
  "```mermaid",
  "C4Deployment",
  '  Deployment_Node(cloud, "A cloud region", "Kubernetes") {',
  '    Container(bus_c, "Event bus", "NATS")',
  '    Container(reports_c, "Reporting", "Node")',
  "  }",
  '  Deployment_Node(site_a, "Harbour Street", "A back room") {',
  '    Container(bus_a, "Event bus", "NATS")',
  '    Container(till_a, "Till", "Node")',
  "  }",
  '  Deployment_Node(site_b, "Market Square", "A back room") {',
  '    Container(bus_b, "Event bus", "NATS")',
  "  }",
  '  Rel(till_a, bus_a, "Publishes to")',
  '  Rel(bus_a, bus_c, "Sends the day\'s work to")',
  '  Rel(bus_b, bus_c, "Sends the day\'s work to")',
  "```",
].join("\n");
const CONTENT = `${CONTAINERS}\n\n${DEPLOYMENT}`;

/** The aliases the drawn chart draws, in its order. */
const order = () => [...drawn.matchAll(/^\s*(\w+)\((\w+)/gm)].filter((m) => !m[1].startsWith("Update") && m[1] !== "Rel").map((m) => m[2]);

const showDeployment = () => fireEvent.click(screen.getByRole("button", { name: /^Deployment/ }));

/** Opens Place and picks the option whose name starts with `name`. */
async function choose(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("combobox", { name: /^Place/ }));
  });
  const option = await screen.findByRole("option", { name: new RegExp(`^${name}`) });
  // Base UI's select picks an option on the pointer's press and release, not a bare click.
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse" });
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option, { pointerType: "mouse" });
    fireEvent.mouseUp(option);
    fireEvent.click(option);
  });
}

describe("Place on Deployment", () => {
  it("lists All places with the view's count and then each place with its count of parts", async () => {
    render(<ArchitectureDrawing page content={CONTENT} onPlace={() => {}} />);
    expect(screen.queryByRole("combobox", { name: /^Place/ })).toBeNull();
    showDeployment();
    const menu = screen.getByRole("combobox", { name: /^Place/ });
    expect(menu.textContent).toContain("All places");
    // Below lg it spans the width under the views.
    expect(menu.className).toContain("max-lg:w-full");
    fireEvent.click(menu);
    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "All places8 parts",
      "A cloud region2 parts",
      "Harbour Street2 parts",
      "Market Square1 part",
    ]);
    await expectAccessible(document.body, "ArchitectureViews");
  });

  it("draws one place's parts and what their lines meet, grouped at the frame's count, and All places as the view is written", async () => {
    const told: (string | null)[] = [];
    render(<ArchitectureDrawing page content={CONTENT} onPlace={(p) => told.push(p)} />);
    showDeployment();
    expect(drawn).not.toContain("UpdateLayoutConfig");
    expect(screen.getByRole("heading", { name: "Parts · 8" })).toBeTruthy();
    await choose("Harbour Street");
    expect(told).toEqual(["site_a"]);
    expect(order()).toEqual(["site_a", "bus_a", "till_a", "called", "cloud", "bus_c"]);
    // The parts beneath, as the Parts panel, offer only what the place draws.
    expect(screen.getByRole("heading", { name: "Parts · 5" })).toBeTruthy();
    expect(drawn).toContain('$c4BoundaryInRow="1"');
    await choose("All places");
    expect(told).toEqual(["site_a", null]);
    expect(order()).toEqual(["cloud", "bus_c", "reports_c", "site_a", "bus_a", "till_a", "site_b", "bus_b"]);
  });

  it("keeps the place across a view switch and in full screen", async () => {
    render(<ArchitectureDrawing page content={CONTENT} onPlace={() => {}} />);
    showDeployment();
    await choose("Market Square");
    fireEvent.click(screen.getByRole("button", { name: /^Containers/ }));
    expect(screen.queryByRole("combobox", { name: /^Place/ })).toBeNull();
    showDeployment();
    expect(screen.getByRole("combobox", { name: /^Place/ }).textContent).toContain("Market Square");
    expect(order()[0]).toBe("site_b");
    fireEvent.click(screen.getAllByRole("button", { name: "Full screen" })[0]);
    const dialog = screen.getByRole("dialog", { name: "Deployment view, full screen" });
    expect(within(dialog).getByRole("combobox", { name: /^Place/ }).textContent).toContain("Market Square");
    expect(order()[0]).toBe("site_b");
  });

  it("opens at the place a link names, and at All places for one the view lacks", () => {
    const told: (string | null)[] = [];
    render(<ArchitectureDrawing page content={CONTENT} view="deployment" place="cloud" onPlace={(p) => told.push(p)} />);
    expect(screen.getByRole("combobox", { name: /^Place/ }).textContent).toContain("A cloud region");
    expect(order().slice(0, 3)).toEqual(["callers", "site_a", "bus_a"]);
    expect(told).toEqual([]);
    cleanup();
    render(<ArchitectureDrawing page content={CONTENT} view="deployment" place="nowhere" onPlace={(p) => told.push(p)} />);
    expect(screen.getByRole("combobox", { name: /^Place/ }).textContent).toContain("All places");
    // Told All places at once, so the page's address stops naming a place it doesn't draw.
    expect(told).toEqual([null]);
  });

  it("opens one place with its node 16px below the frame's top, and another place chosen afresh on its own", async () => {
    const box = SVGElement.prototype.getBoundingClientRect;
    // Market Square's outline 300px down the drawing, everything else at its top.
    SVGElement.prototype.getBoundingClientRect = function (this: SVGElement) {
      const top = this.tagName === "rect" && this.parentElement?.textContent === "Market Square" ? 300 : 0;
      return { top, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    try {
      render(<ArchitectureDrawing page content={CONTENT} view="deployment" place="site_a" onPlace={() => {}} />);
      const opened = () => {
        const layer = screen.getByRole("region", { name: "Diagram" }).querySelector<HTMLElement>('[style*="translate"]')!;
        const [, y, scale] = /translate\(0px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(layer.style.transform)!.map(Number);
        return { y, scale };
      };
      expect(opened().y).toBe(0);
      await choose("Market Square");
      const { y, scale } = opened();
      expect(y).toBeCloseTo(16 - 300 * scale, 3);
    } finally {
      SVGElement.prototype.getBoundingClientRect = box;
    }
  });

  it("offers no Place where Deployment has one place alone", () => {
    const one = CONTENT.replace(/  Deployment_Node\(site_a[\s\S]*?\n  }\n  Deployment_Node\(site_b[\s\S]*?\n  }\n/, "").replace(/  Rel\(\w+_[ab],.*\n/g, "");
    render(<ArchitectureDrawing page content={one} view="deployment" onPlace={() => {}} />);
    expect(order()).toEqual(["cloud", "bus_c", "reports_c"]);
    expect(screen.queryByRole("combobox", { name: /^Place/ })).toBeNull();
  });

  it("isn't offered without onPlace, as on a change's or a card's drawing", () => {
    render(<ArchitectureDrawing content={CONTENT} view="deployment" place="cloud" />);
    expect(screen.queryByRole("combobox", { name: /^Place/ })).toBeNull();
    expect(order()[0]).toBe("cloud");
    expect(drawn).not.toContain("UpdateLayoutConfig");
  });
});
