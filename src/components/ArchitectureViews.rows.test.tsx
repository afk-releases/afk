// @vitest-environment jsdom
//
// AFK-14969. How many shapes an Architecture's views draw in a row, as its
// callers share the count: a change's Before and After draw with one, a
// frame in full screen sets it while it is there, and choosing another
// view in full screen stays in full screen.

import { useEffect, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** The charts each frame was last handed, by the frame's name. */
const drawn = new Map<string, string>();

// jsdom can't lay Mermaid out: the stand-in records the chart its frame hands it, by the frame's name, and
// draws it 300px wide a shape in a row, so where a view opens shows the count it opened at.
vi.mock("./Markdown", () => ({
  default: ({ children }: { children: string }) => <span>{children}</span>,
  MermaidDiagram: function Stand({ chart, onDrawn }: { chart: string; onDrawn?: (svg: SVGSVGElement) => void }) {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
      const frame = ref.current!.closest('[role="region"]');
      drawn.set(frame?.getAttribute("aria-label") ?? "", chart);
      onDrawn?.(ref.current!.querySelector("svg")!);
    }, [chart, onDrawn]);
    const wide = 300 * Number(/\$c4ShapeInRow="(\d+)"/.exec(chart)?.[1] ?? 4);
    return (
      <div ref={ref} className="mermaid-diagram">
        <svg aria-roledescription="c4" data-c4-framed="1" viewBox={`0 0 ${wide} 800`} />
      </div>
    );
  },
}));

const { ArchitectureChange, ArchitectureDrawing } = await import("./ArchitectureViews");
const { SETTLE_MS } = await import("./C4Frame");

const watchers = new Set<() => void>();
const resized = () => act(() => watchers.forEach((w) => w()));

beforeAll(() => {
  // A frame in full screen is 1,900px wide, and one on the page 1,100px.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.closest('[role="dialog"]') ? 1900 : 1100;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
});
afterAll(() => {
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
beforeEach(() => {
  drawn.clear();
  vi.useFakeTimers();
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
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const CONTAINERS = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(server, "Server", "Next.js", "the back office")',
  '  ContainerDb(db, "Postgres", "Postgres", "sales")',
  "```",
].join("\n");
const CHANGED = CONTAINERS.replace('  ContainerDb(db, "Postgres", "Postgres", "sales")', '  ContainerDb(db, "Postgres", "Postgres 18", "sales")');
const CONTEXT = ["## Context", "```mermaid", "C4Context", '  System(shop, "Fixture shop", "sells things")', "```"].join("\n");

const row = (chart: string | undefined) => /\$c4ShapeInRow="(\d+)"/.exec(chart ?? "")?.[1];

describe("a change's Before and After", () => {
  it("draw with one count, the full-screen frame's while it is there, and the page's again once it leaves", () => {
    render(<ArchitectureChange before={CONTAINERS} after={CHANGED} />);
    expect([row(drawn.get("Diagram, before")), row(drawn.get("Diagram, after"))]).toEqual(["4", "4"]);
    const zoom = () => screen.getAllByRole("status", { name: "Zoom level" }).map((z) => z.textContent);
    // 1,100 of a drawing 1,200 wide.
    expect(zoom()).toEqual(["92%", "92%"]);
    const [beforeFull] = screen.getAllByRole("button", { name: "Full screen" });
    fireEvent.click(beforeFull);
    resized();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect([row(drawn.get("Diagram, before")), row(drawn.get("Diagram, after"))]).toEqual(["7", "7"]);
    // Reopened at the new count: 1,900 of 2,100 in full screen, never the page's 92% kept.
    expect(zoom()[0]).toBe("90%");
    // The page's frame, told again behind full screen, doesn't narrow the view in it.
    resized();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(row(drawn.get("Diagram, before"))).toBe("7");
    fireEvent.click(screen.getByRole("button", { name: "Leave full screen" }));
    resized();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect([row(drawn.get("Diagram, before")), row(drawn.get("Diagram, after"))]).toEqual(["4", "4"]);
  });
});

describe("the Architect page's drawing", () => {
  it("stays in full screen when another view is chosen there, and draws that view at full screen's count", () => {
    render(<ArchitectureDrawing content={`${CONTEXT}\n\n${CONTAINERS}`} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Full screen" })[0]);
    resized();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    const dialog = screen.getByRole("dialog", { name: "Containers view, full screen" });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Context\s/ }));
    expect(screen.getByRole("dialog", { name: "Context view, full screen" })).toBeTruthy();
    expect(drawn.get("Diagram")).toMatch(/^C4Context\n/);
    expect(row(drawn.get("Diagram"))).toBe("7");
  });
});

describe("the parts outside the product, grouped (AFK-14988)", () => {
  const SHOP = [
    "## Containers",
    "```mermaid",
    "C4Container",
    '  Person(owner, "Owner", "runs the shop")',
    '  System_Ext(bank, "Bank", "takes payments")',
    '  System_Boundary(shop, "Fixture shop") {',
    '    Container(server, "Server", "Next.js", "the back office")',
    "  }",
    '  Rel(owner, server, "sells through")',
    '  Rel(server, bank, "charges through")',
    "```",
  ].join("\n");
  const DEPLOYMENT = ["## Deployment", "```mermaid", "C4Deployment", '  Deployment_Node(cloud, "Fixture shop", "Kubernetes") {', '    Container(server_d, "Server")', "  }", "```"].join("\n");
  /** The aliases a chart draws, in its order, and the groups' boundaries among them. */
  const order = (chart: string | undefined) => [...(chart ?? "").matchAll(/^\s*(\w+)\((\w+)/gm)].filter((m) => !m[1].startsWith("Update") && m[1] !== "Rel").map((m) => m[2]);

  it("draws callers above the product and what it calls beneath, one boundary a row, on the page and in a change's Before and After", () => {
    render(<ArchitectureDrawing content={`${SHOP}\n\n${DEPLOYMENT}`} productName="Fixture shop" />);
    expect(order(drawn.get("Diagram"))).toEqual(["callers", "owner", "shop", "server", "called", "bank"]);
    expect(drawn.get("Diagram")).toContain('$c4ShapeInRow="4", $c4BoundaryInRow="1"');
    cleanup();
    drawn.clear();
    render(<ArchitectureChange before={SHOP} after={SHOP.replace('"the back office"', '"the till"')} productName="Fixture shop" />);
    fireEvent.click(screen.getByRole("switch", { name: "Only what changed" }));
    expect(order(drawn.get("Diagram, before"))).toEqual(["callers", "owner", "shop", "server", "called", "bank"]);
    expect(order(drawn.get("Diagram, after"))).toEqual(["callers", "owner", "shop", "server", "called", "bank"]);
  });

  it("draws only what a change touches, grouped, in Before and After, and the whole view once it is switched off (AFK-14992)", () => {
    render(<ArchitectureChange before={SHOP} after={SHOP.replace('"charges through"', '"pays through"')} productName="Fixture shop" />);
    // The line it changes and both its ends, the product's boundary holding one of them, and the owner left out.
    expect(order(drawn.get("Diagram, before"))).toEqual(["shop", "server", "called", "bank"]);
    expect(order(drawn.get("Diagram, after"))).toEqual(["shop", "server", "called", "bank"]);
    expect(drawn.get("Diagram, after")).toContain('$c4BoundaryInRow="1"');
    fireEvent.click(screen.getByRole("switch", { name: "Only what changed" }));
    expect(order(drawn.get("Diagram, before"))).toEqual(["callers", "owner", "shop", "server", "called", "bank"]);
    expect(order(drawn.get("Diagram, after"))).toEqual(["callers", "owner", "shop", "server", "called", "bank"]);
  });

  it("keeps where each way was moved to apart, so the whole view never opens where the narrowed one was zoomed (AFK-14992)", () => {
    render(<ArchitectureChange before={CONTAINERS} after={CHANGED} />);
    const zoom = () => screen.getAllByRole("status", { name: "Zoom level" })[1].textContent;
    const fitted = zoom();
    fireEvent.click(screen.getAllByRole("button", { name: "Zoom in" })[1]);
    const zoomed = zoom();
    expect(zoomed).not.toBe(fitted);
    fireEvent.click(screen.getByRole("switch", { name: "Only what changed" }));
    expect(zoom()).toBe(fitted);
    fireEvent.click(screen.getByRole("switch", { name: "Only what changed" }));
    expect(zoom()).toBe(zoomed);
  });

  it("draws a pick that leaves the product out as written, neither grouped nor outlined as the product (AFK-14992)", () => {
    const LOOSE = ["## Context", "```mermaid", "C4Context", '  Person(owner, "Owner", "runs the shop")', '  System(shop, "Fixture shop", "sells things")', '  System_Ext(bank, "Bank", "takes payments")', '  Rel(owner, shop, "sells through")', "```"].join("\n");
    render(<ArchitectureChange before={LOOSE} after={LOOSE.replace('"takes payments"', '"takes cards"')} productName="Fixture shop" />);
    expect(order(drawn.get("Diagram, after"))).toEqual(["bank"]);
    expect(drawn.get("Diagram, after")).not.toContain("UpdateElementStyle(shop");
    expect(drawn.get("Diagram, after")).toContain('$c4BoundaryInRow="2"');
  });

  it("groups Containers around its only boundary where it is labelled differently from the product (AFK-15034)", () => {
    render(<ArchitectureDrawing content={`${SHOP}\n\n${DEPLOYMENT}`} productName="Another" />);
    expect(order(drawn.get("Diagram"))).toEqual(["callers", "owner", "shop", "server", "called", "bank"]);
    expect(drawn.get("Diagram")).toContain('$c4BoundaryInRow="1"');
  });

  it("draws a whole Deployment, and a view with two boundaries, neither named for the product, as written", () => {
    const two = SHOP.replace('  System_Ext(bank, "Bank", "takes payments")', '  System_Boundary(bank, "Bank") {\n    Container(ledger, "Ledger", "Go", "accounts")\n  }');
    render(<ArchitectureDrawing content={`${two}\n\n${DEPLOYMENT}`} productName="Another" />);
    expect(order(drawn.get("Diagram"))).toEqual(["owner", "bank", "ledger", "shop", "server"]);
    expect(drawn.get("Diagram")).toContain('$c4BoundaryInRow="2"');
    fireEvent.click(screen.getByRole("button", { name: /^Deployment/ }));
    expect(drawn.get("Diagram")).toBe('C4Deployment\n  Deployment_Node(cloud, "Fixture shop", "Kubernetes") {\n    Container(server_d, "Server")\n  }\n');
  });
});
