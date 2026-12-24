// @vitest-environment jsdom
//
// AFK-14991. Only its lines on the Architect page: the panel and the phone's
// sheet offer it, it redraws the view with the part and the parts its lines
// meet, a chip names it after the views or Place, its × brings every line
// back with the part chosen, and a view switch or another place drops it.
// The Parts panel lists only what is drawn, here and on a change's drawing
// while Only what changed is on.

import { useEffect, useId, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { expectAccessible } from "./test-a11y";

/** The chart the drawing's frame was last handed. */
let drawn = "";

// jsdom can't lay Mermaid out: the stand-in draws each part of the chart as a box Mermaid would id, and records the chart.
vi.mock("./Markdown", () => ({
  default: ({ children }: { children: string }) => <span>{children}</span>,
  MermaidDiagram: function Stand({ chart, onDrawn }: { chart: string; onDrawn?: (svg: SVGSVGElement) => void }) {
    const ref = useRef<HTMLDivElement>(null);
    const id = `m${useId().replace(/\W/g, "")}`;
    useEffect(() => {
      drawn = chart;
      onDrawn?.(ref.current!.querySelector("svg")!);
    }, [chart, onDrawn]);
    const parts = [...chart.matchAll(/^\s*\w+\((\w+), "([^"]+)"/gm)].map((m) => [m[1], m[2]]);
    return (
      <div ref={ref} className="mermaid-diagram">
        <svg id={id} aria-roledescription="c4" data-c4-framed="1" viewBox="0 0 1000 800">
          {parts.map(([alias, name]) => (
            <g key={alias} id={`${id}-${alias}`}>
              <text>{name}</text>
            </g>
          ))}
        </svg>
      </div>
    );
  },
}));

const { ArchitectureChange, ArchitectureDrawing } = await import("./ArchitectureViews");

const CONTAINERS = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Person(guest, "Guest")',
  '  System_Ext(bank, "Bank", "takes payments")',
  '  System_Boundary(shop, "Fixture shop") {',
  '    Container(web, "Web app", "Next.js", "the till")',
  '    ContainerDb(db, "Orders store", "Postgres", "sales")',
  '    Container(admin, "Admin", "Next.js", "the back office")',
  "  }",
  '  Rel(guest, web, "Orders with")',
  '  Rel(web, db, "Reads and writes")',
  '  Rel(web, bank, "Charges cards through")',
  '  Rel(admin, db, "Reads")',
  "```",
].join("\n");
const DEPLOYMENT = [
  "## Deployment",
  "```mermaid",
  "C4Deployment",
  '  Deployment_Node(cloud, "A cloud region", "Kubernetes") {',
  '    Container(bus_c, "Cloud bus", "NATS")',
  '    Container(reports_c, "Reporting", "Node")',
  "  }",
  '  Deployment_Node(site_a, "Harbour Street", "A back room") {',
  '    Container(bus_a, "Harbour bus", "NATS")',
  '    Container(till_a, "Till", "Node")',
  "  }",
  '  Deployment_Node(site_b, "Market Square", "A back room") {',
  '    Container(bus_b, "Market bus", "NATS")',
  "  }",
  '  Rel(till_a, bus_a, "Publishes to")',
  '  Rel(bus_a, bus_c, "Sends the day\'s work to")',
  '  Rel(bus_b, bus_c, "Sends the day\'s work to")',
  '  Rel(reports_c, bus_c, "Reads")',
  "```",
].join("\n");
const CONTENT = `${CONTAINERS}\n\n${DEPLOYMENT}`;

beforeAll(() => {
  // A frame on the page is 1,100px wide, which holds four shapes a row.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1100 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
  (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () => ({ x: 0, y: 0, width: 100, height: 50 }) as DOMRect;
});
afterAll(() => {
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
let scrolled = 0;
beforeEach(() => {
  drawn = "";
  scrolled = 0;
  Element.prototype.scrollIntoView = () => {
    scrolled++;
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The aliases the drawn chart draws, in its order. */
const order = () => [...drawn.matchAll(/^\s*(\w+)\((\w+)/gm)].filter((m) => !m[1].startsWith("Update") && m[1] !== "Rel").map((m) => m[2]);
const lines = () => [...drawn.matchAll(/^\s*Rel\((\w+), (\w+)/gm)].map((m) => `${m[1]}->${m[2]}`);

const region = () => screen.getByRole("region", { name: "Diagram" });
const choosePart = (name: string) => act(() => within(region()).getByRole("button", { name }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
const panel = () => screen.queryByRole("complementary", { name: "Parts" });
const listed = () => within(panel()!).getAllByRole("listitem").map((li) => li.querySelector("span")!.textContent);
const onlyItsLines = () => fireEvent.click(within(panel()!).getByRole("button", { name: "Only its lines" }));
const chip = () => screen.queryByText(/^Only .+(?:'s|') lines$/);
const ringed = () => [...region().querySelectorAll(".c4-chosen")].map((el) => el.textContent);
const showView = (name: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));

/** Opens Place and picks the option whose name starts with `name`. */
async function choosePlace(name: string) {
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

describe("Only its lines", () => {
  it("redraws the view with the part, the parts its lines meet and those lines, grouped, the panel away and the part ringed", async () => {
    render(<ArchitectureDrawing page content={CONTENT} productName="Fixture shop" onPlace={() => {}} />);
    expect(order()).toEqual(["callers", "guest", "shop", "web", "db", "admin", "called", "bank"]);
    choosePart("Web app");
    onlyItsLines();
    expect(order()).toEqual(["callers", "guest", "shop", "web", "db", "called", "bank"]);
    expect(lines()).toEqual(["guest->web", "web->db", "web->bank"]);
    expect(drawn).toContain('$c4BoundaryInRow="1"');
    expect(panel()).toBeNull();
    expect(ringed()).toEqual(["Web app"]);
    // The Parts panel lists only the parts drawn.
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    expect(listed()).toEqual(["Guest", "Bank", "Web app", "Orders store"]);
    await expectAccessible(document.body, "ArchitectureViews");
  });

  it("opens on the part, 16px below the frame's top", () => {
    const box = SVGElement.prototype.getBoundingClientRect;
    // The web app 300px down the drawing, everything else at its top.
    SVGElement.prototype.getBoundingClientRect = function (this: SVGElement) {
      const top = this.tagName === "g" && this.textContent?.startsWith("Web app") ? 300 : 0;
      return { top, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    try {
      render(<ArchitectureDrawing page content={CONTENT} productName="Fixture shop" />);
      const opened = () => {
        const layer = region().querySelector<HTMLElement>('[style*="translate"]')!;
        const [, y, scale] = /translate\(0px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(layer.style.transform)!.map(Number);
        return { y, scale };
      };
      choosePart("Web app");
      onlyItsLines();
      const { y, scale } = opened();
      expect(y).toBeCloseTo(16 - 300 * scale, 3);
    } finally {
      SVGElement.prototype.getBoundingClientRect = box;
    }
  });

  it("shows a chip after the views whose × brings every line back with the part chosen and its panel open, the frame left where it is", () => {
    render(<ArchitectureDrawing page content={CONTENT} productName="Fixture shop" />);
    choosePart("Web app");
    onlyItsLines();
    expect(chip()!.textContent).toBe("Only Web app's lines");
    // After the views, in the toolbar's first group.
    expect(screen.getByRole("group", { name: "Which view" }).parentElement!.contains(chip())).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Show every line" }));
    expect(chip()).toBeNull();
    expect(order()).toEqual(["callers", "guest", "shop", "web", "db", "admin", "called", "bank"]);
    expect(within(panel()!).getByRole("heading", { level: 2, name: "Web app" })).toBeTruthy();
    expect(ringed()).toEqual(["Web app"]);
    expect(scrolled).toBe(0);
  });

  it("names a part ending in s with its possessive alone", () => {
    render(<ArchitectureDrawing page content={CONTENT.replace('"Guest")', '"Guests")')} productName="Fixture shop" />);
    choosePart("Guests");
    onlyItsLines();
    expect(chip()!.textContent).toBe("Only Guests' lines");
  });

  it("is dropped by a view switch and kept in full screen", () => {
    render(<ArchitectureDrawing page content={CONTENT} productName="Fixture shop" />);
    choosePart("Orders store");
    onlyItsLines();
    fireEvent.click(screen.getAllByRole("button", { name: "Full screen" })[0]);
    const dialog = screen.getByRole("dialog", { name: "Containers view, full screen" });
    expect(within(dialog).getByText("Only Orders store's lines")).toBeTruthy();
    expect(order()).toEqual(["shop", "web", "db", "admin"]);
    fireEvent.click(within(dialog).getByRole("button", { name: /^Deployment/ }));
    expect(chip()).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /^Containers/ }));
    expect(chip()).toBeNull();
    expect(order()).toContain("bank");
  });

  it("on a phone is offered by the sheet, and the chip sits above the frame", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(<ArchitectureDrawing page content={CONTENT} productName="Fixture shop" />);
    choosePart("Bank");
    const sheet = screen.getByRole("dialog", { name: "Bank" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Only its lines" }));
    expect(screen.queryByRole("dialog", { name: "Bank" })).toBeNull();
    expect(order()).toEqual(["shop", "web", "called", "bank"]);
    expect(chip()!.compareDocumentPosition(region()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The rows beneath list only the parts drawn.
    const rows = screen.getByRole("heading", { name: /^Parts · / }).closest("section")!;
    expect(within(rows).getByRole("heading").textContent).toBe("Parts · 2");
  });

  it("on Deployment with a place chosen draws each part in its own place's box, after Place, and another place drops it", async () => {
    render(<ArchitectureDrawing page content={CONTENT} productName="Fixture shop" onPlace={() => {}} />);
    showView("Deployment");
    await choosePlace("Harbour Street");
    choosePart("Harbour bus");
    onlyItsLines();
    expect(order()).toEqual(["site_a", "bus_a", "till_a", "called", "cloud", "bus_c"]);
    expect(lines()).toEqual(["till_a->bus_a", "bus_a->bus_c"]);
    expect(screen.getByRole("combobox", { name: /^Place/ }).textContent).toContain("Harbour Street");
    // The chip follows Place.
    expect(screen.getByRole("combobox", { name: /^Place/ }).compareDocumentPosition(chip()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    expect(listed()).toEqual(["A cloud region", "Cloud bus", "Harbour Street", "Harbour bus", "Till"]);
    await choosePlace("Market Square");
    expect(chip()).toBeNull();
    expect(order()[0]).toBe("site_b");
  });

  it("draws a part in another place in that place's box, whatever Place shows", async () => {
    render(<ArchitectureDrawing page content={CONTENT} productName="Fixture shop" onPlace={() => {}} />);
    showView("Deployment");
    await choosePlace("Market Square");
    choosePart("Cloud bus");
    onlyItsLines();
    expect(order()).toEqual(["callers", "site_a", "bus_a", "site_b", "bus_b", "cloud", "bus_c", "reports_c"]);
    expect(screen.getByRole("combobox", { name: /^Place/ }).textContent).toContain("Market Square");
  });

  it("isn't offered on a drawing off the page, as the Architect card's", () => {
    render(<ArchitectureDrawing content={CONTENT} productName="Fixture shop" />);
    choosePart("Web app");
    expect(within(panel()!).queryByRole("button", { name: "Only its lines" })).toBeNull();
  });
});

describe("a change's drawing", () => {
  const after = CONTENT.replace('  Rel(admin, db, "Reads")', '  Rel(admin, db, "Reads and writes")').replace('Container(admin, "Admin", "Next.js", "the back office")', 'Container(admin, "Admin", "Next.js", "the office")');

  it("offers no Only its lines, and lists only the parts drawn while Only what changed is on, Before and After", () => {
    render(<ArchitectureChange before={CONTENT} after={after} productName="Fixture shop" />);
    const pane = (which: string) => within(screen.getByRole("region", { name: `Diagram, ${which}` }));
    // Before's toolbar, then After's.
    const toggle = (which: string) => screen.getAllByRole("button", { name: "Parts" })[which === "before" ? 0 : 1];
    for (const which of ["after", "before"]) {
      fireEvent.click(toggle(which));
      const list = within(pane(which).getByRole("complementary", { name: "Parts" }));
      expect(list.getAllByRole("listitem").map((li) => li.querySelector("span")!.textContent)).toEqual(["Orders store", "Admin"]);
      act(() => pane(which).getByRole("button", { name: "Admin" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(list.queryByRole("button", { name: "Only its lines" })).toBeNull();
    }
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(toggle("after"));
    expect(within(pane("after").getByRole("complementary", { name: "Parts" })).getAllByRole("listitem")).toHaveLength(5);
  });
});
