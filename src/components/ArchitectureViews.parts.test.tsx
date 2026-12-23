// @vitest-environment jsdom
//
// AFK-14989. A part's lines both ways, and where a drawing's parts are
// listed: an accepted page's in the Parts panel and, on a phone, as rows
// beneath the drawing that choose a part; a first drawing under review's, a
// change's and a card's in the table beneath, which the panel links to.

import { useEffect, useId, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readArchitecture } from "@/lib/architecture";

// jsdom can't lay Mermaid out: the stand-in draws each part of the chart as a box Mermaid would id, named by its words.
vi.mock("./Markdown", () => ({
  default: ({ children }: { children: string }) => <span>{children}</span>,
  MermaidDiagram: function Stand({ chart, onDrawn }: { chart: string; onDrawn?: (svg: SVGSVGElement) => void }) {
    const ref = useRef<HTMLDivElement>(null);
    // Each drawing's own ids, as Mermaid gives them, so a Before and an After never share a part.
    const id = `m${useId().replace(/\W/g, "")}`;
    useEffect(() => onDrawn?.(ref.current!.querySelector("svg")!), [chart, onDrawn]);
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

const { ArchitectureChange, ArchitectureDrawing, partsOf } = await import("./ArchitectureViews");

const CONTAINERS = [
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(server, "Server", "Next.js", "the back office")',
  '  Container(worker, "Worker", "Node", "sends receipts")',
  '  ContainerDb(db, "Postgres", "Postgres", "sales")',
  '  Rel(server, db, "Reads and writes", "SQL")',
  '  Rel(worker, db, "reads orders")',
  '  Rel(server, worker, "queues receipts")',
  "```",
  "| Alias | Name | What it is | Evidence |",
  "|---|---|---|---|",
  "| server | Server | The app | `image:app/Dockerfile` |",
].join("\n");

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1100 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
  (SVGElement.prototype as unknown as { getBBox: () => DOMRect }).getBBox = () => ({ x: 0, y: 0, width: 100, height: 50 }) as DOMRect;
  Element.prototype.scrollIntoView = () => {};
});
afterAll(() => {
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});
beforeEach(() => {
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

const choose = (name: string) => act(() => screen.getByRole("button", { name }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
const panel = () => screen.getByRole("complementary", { name: "Parts" });

describe("a part's lines", () => {
  it("lists every line that reaches a part as well as those it draws, each by the part at its other end", () => {
    const views = readArchitecture(CONTAINERS);
    const parts = partsOf(views.diagrams.containers!, views.evidence, views.described);
    expect(parts.db.calls).toEqual([]);
    expect(parts.db.calledBy).toEqual(["Server, reads and writes, over SQL", "Worker, reads orders"]);
    expect(parts.server.calls).toEqual(["Postgres, reads and writes, over SQL", "Worker, queues receipts"]);
    expect(parts.server.calledBy).toEqual([]);
    expect(parts.worker.calls).toEqual(["Postgres, reads orders"]);
    expect(parts.worker.calledBy).toEqual(["Server, queues receipts"]);
  });
});

describe("an accepted page's parts", () => {
  it("has no table, and its rows find a part and choose it in the drawing, whose panel links to no row", () => {
    render(<ArchitectureDrawing page content={CONTAINERS} productName="Fixture shop" />);
    expect(screen.queryByRole("table")).toBeNull();
    const rows = screen.getByRole("heading", { name: "Parts · 3" }).closest("section")!;
    const named = () => within(rows).queryAllByRole("listitem").map((li) => li.querySelector("span")!.textContent);
    expect(named()).toEqual(["Server", "Worker", "Postgres"]);
    // Each row: its name, its kind and its description, cut to two lines.
    expect(within(rows).getByRole("button", { name: /^Server/ }).querySelector(".line-clamp-2")!.textContent).toBe("The app");
    fireEvent.click(within(rows).getByRole("button", { name: "Find a part" }));
    fireEvent.change(within(rows).getByRole("searchbox", { name: "Find a part" }), { target: { value: "post" } });
    expect(named()).toEqual(["Postgres"]);
    fireEvent.click(within(rows).getByRole("button", { name: /^Postgres/ }));
    expect(within(panel()).getByRole("heading", { level: 2, name: "Postgres" })).toBeTruthy();
    expect(within(panel()).getByRole("heading", { name: "Its lines · 0 out, 2 in" })).toBeTruthy();
    expect(within(panel()).queryByRole("button", { name: "Row in the parts" })).toBeNull();
  });

  it("opens a phone's sheet from a row, listing what calls the part", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(<ArchitectureDrawing page content={CONTAINERS} productName="Fixture shop" />);
    const rows = screen.getByRole("heading", { name: "Parts · 3" }).closest("section")!;
    fireEvent.click(within(rows).getByRole("button", { name: /^Postgres/ }));
    const sheet = screen.getByRole("dialog", { name: "Postgres" });
    expect(within(sheet).getByRole("heading", { name: "It is called by" }).nextElementSibling!.textContent).toBe("Server, reads and writes, over SQLWorker, reads orders");
    expect(within(sheet).queryByRole("button", { name: "Row in the parts" })).toBeNull();
    // A second tap on the same row chooses it again once the sheet is put away.
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    fireEvent.click(within(rows).getByRole("button", { name: /^Postgres/ }));
    expect(screen.getByRole("dialog", { name: "Postgres" })).toBeTruthy();
  });
});

describe("a drawing with a table beneath", () => {
  it("keeps every part listed beneath a first drawing under review, and its panel opens a part's row", () => {
    render(<ArchitectureDrawing page review content={CONTAINERS} productName="Fixture shop" />);
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(4);
    expect(screen.queryByRole("heading", { name: /^Parts · / })).toBeNull();
    choose("Worker");
    fireEvent.click(within(panel()).getByRole("button", { name: "Row in the parts" }));
    expect(screen.queryByRole("complementary", { name: "Parts" })).toBeNull();
    expect(document.activeElement?.textContent).toContain("Worker");
  });

  it("keeps a card's table and its links", () => {
    render(<ArchitectureDrawing content={CONTAINERS} productName="Fixture shop" />);
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(4);
    choose("Server");
    expect(within(panel()).getByRole("button", { name: "Row in the parts" })).toBeTruthy();
  });

  it("links a change's part to its row, but not a part the change removes", () => {
    const after = CONTAINERS.replace('  Container(worker, "Worker", "Node", "sends receipts")\n', "").replace(/ {2}Rel\(\w+, worker.*\n|  Rel\(worker.*\n/g, "");
    render(<ArchitectureChange before={CONTAINERS} after={after} productName="Fixture shop" />);
    fireEvent.click(screen.getByRole("button", { name: "Before" }));
    const before = within(screen.getByRole("region", { name: "Diagram, before" }));
    const beforePanel = () => before.getByRole("complementary", { name: "Parts" });
    act(() => before.getByRole("button", { name: "Worker" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(within(beforePanel()).queryByRole("button", { name: "Row in the parts" })).toBeNull();
    act(() => before.getByRole("button", { name: "Server" }).dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(within(beforePanel()).getByRole("button", { name: "Row in the parts" })).toBeTruthy();
  });
});
