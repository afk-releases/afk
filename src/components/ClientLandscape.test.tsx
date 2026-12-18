// @vitest-environment jsdom
//
// AFK-2433. A client's Overview draws how its products connect: a card
// only where it has a relationship, each a C4 `Rel` from provider to
// consumer labelled with its kind and what crosses, its line opening the
// relationship whole, and the live products with none named beneath. A
// product another team runs is outlined with dashes, keyed (AFK-2661).

import { useEffect, useRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientLandscape as Landscape, RelationshipView } from "@/lib/domain/relationships";
import { expectAccessible } from "./test-a11y";

const rel = (over: Partial<RelationshipView> & Pick<RelationshipView, "id" | "provider" | "consumer" | "kind" | "crosses">): RelationshipView => ({
  providerId: over.provider.id,
  consumerId: over.consumer.id,
  contract: "",
  evidence: [],
  roles: ["architect"],
  recordedBy: over.provider.id,
  amendmentId: "a1",
  acceptedAt: "2026-10-24T10:00:00.000Z",
  acceptedBy: { id: "person:1", name: "Ada Okafor" },
  release: null,
  pin: null,
  watch: null,
  releaseRead: null,
  ...over,
});

const platform = { id: "p1", name: "Fixture platform", slug: "fixture-platform" };
const till = { id: "p2", name: "Fixture till", slug: "fixture-till" };

const hosting = rel({
  id: "r1",
  provider: platform,
  consumer: till,
  kind: "hosting",
  crosses: "its live cluster",
  contract: "platform/charts/till",
  evidence: ["platform/charts/**"],
  roles: ["architect", "ops_manager"],
});

let data: Landscape | null = null;
// Why the first read failed, in afk's words, for the tests that say so (AFK-9161); data stays null then.
let failure: string | null = null;

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: failure === null ? data : null, failure, missing: false, setData: () => {}, refresh: () => {} }),
}));
// jsdom can't lay Mermaid out, so the stand-in draws what Mermaid's C4 draws:
// each System a box with Mermaid's id, the drawing's and its alias; for each Rel, a line with an arrowhead followed by its label, and hands it on;
// or, `framed`, as `frameC4` leaves it: every label after every line, each
// marked with its line's index (AFK-3516).
let framed = false;
vi.mock("./Markdown", () => ({
  MermaidDiagram: ({ chart, onDrawn }: { chart: string; onDrawn?: (svg: SVGSVGElement) => void }) => {
    const ref = useRef<HTMLDivElement>(null);
    const rels = [...chart.matchAll(/Rel\(\w+, \w+, "([^"]*)"\)/g)].map((m) => m[1]);
    const systems = [...chart.matchAll(/System\((\w+), "([^"]*)"(?:, "([^"]*)")?\)/g)].map((m) => ({ alias: m[1], name: m[2], descr: m[3] }));
    useEffect(() => {
      const svg = ref.current!.querySelector("svg")!;
      onDrawn?.(svg);
    }, [onDrawn]);
    return (
      <div ref={ref} className="mermaid-diagram">
        <svg id="mermaid-l" aria-roledescription="c4" role="img" aria-label="landscape">
          {systems.map((x) => (
            <g key={x.alias} id={`mermaid-l-${x.alias}`}>
              <rect stroke="#89b4fa" />
              <g className="label">
                <text>{x.name}</text>
                {x.descr && <text>{x.descr}</text>}
              </g>
            </g>
          ))}
          <defs>
            <marker id="arrowhead">
              <path d="M 0 0" />
            </marker>
          </defs>
          {framed ? (
            <g>
              {rels.map((label) => (
                <line key={label} x1="0" y1="0" x2="10" y2="10" stroke="#444444" markerEnd="url(#arrowhead)" />
              ))}
              {rels.map((label, i) => (
                <text key={label} fill="#444444" data-c4-label={i}>
                  {label}
                </text>
              ))}
            </g>
          ) : (
            rels.map((label) => (
              <g key={label}>
                <line x1="0" y1="0" x2="10" y2="10" stroke="#444444" markerEnd="url(#arrowhead)" />
                <text fill="#444444">{label}</text>
              </g>
            ))
          )}
        </svg>
      </div>
    );
  },
}));

const { default: ClientLandscape, landscapeChart, landscapeLines, lineName, UNMANAGED_DASH } = await import("./ClientLandscape");

afterEach(() => {
  cleanup();
  data = null;
  failure = null;
  framed = false;
});

describe("landscapeChart", () => {
  it("writes each product once as a System, and each pair's line as a Rel from provider to consumer", () => {
    const site = { id: "p3", name: 'The "site"', slug: "site" };
    const logs = rel({ id: "r2", provider: platform, consumer: till, kind: "data", crosses: "its own logs" });
    const long = rel({ id: "r3", provider: platform, consumer: site, kind: "api", crosses: "x".repeat(80) });
    const lines = landscapeLines([hosting, long, logs]);
    expect(lines.map((l) => l.relationships.map((r) => r.id))).toEqual([["r1", "r2"], ["r3"]]);
    expect(landscapeChart(lines).split("\n").slice(0, 7)).toEqual([
      '%%{init: {"c4": {"c4ShapeMargin": 120}}}%%',
      "C4Context",
      '  System(p0, "Fixture platform")',
      '  System(p1, "Fixture till")',
      `  System(p2, "The 'site'")`,
      '  Rel(p0, p1, "Hosting, Data · 2 relationships")',
      `  Rel(p0, p2, "API · ${"x".repeat(29)}…")`,
    ]);
    expect(lineName(lines[0])).toBe("Hosting, Data · 2 relationships, from Fixture platform to Fixture till: Hosting · its live cluster; Data · its own logs");
    // A product another team runs reads "Run by <team>" under its name (AFK-14305).
    expect(landscapeChart(lines, new Map([["p3", 'The "web" team']])).split("\n")[4]).toBe(`  System(p2, "The 'site'", "Run by The 'web' team")`);
    expect(lineName(lines[1])).toBe(`API · ${"x".repeat(29)}…, from Fixture platform to The "site": API · ${"x".repeat(80)}`);
  });
});

describe("How its products connect", () => {
  it("shows nothing where the client has no relationship", () => {
    data = { products: [{ ...platform, archived: false }], relationships: [] };
    const { container } = render(<ClientLandscape clientId="c1" />);
    expect(container.innerHTML).toBe("");
  });

  it("draws the relationship's line labelled, names the live products with none, and opens the relationship from its line", async () => {
    data = {
      products: [
        { ...platform, archived: false },
        { ...till, archived: false },
        { id: "p3", name: "Fixture site", slug: "fixture-site", archived: false },
        { id: "p4", name: "Fixture old", slug: "fixture-old", archived: true },
      ],
      relationships: [hosting],
    };
    render(<ClientLandscape clientId="c1" />);
    expect(screen.getByRole("heading", { name: "How the products connect" })).toBeTruthy();
    expect(screen.getByText("No relationships recorded: Fixture site.")).toBeTruthy();
    const line = screen.getByRole("button", { name: "Hosting · its live cluster, from Fixture platform to Fixture till" });
    expect(line.textContent).toBe("Hosting · its live cluster");
    await expectAccessible(document.body, "ClientLandscape");

    fireEvent.keyDown(line, { key: "Enter" });
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Fixture platform → Fixture till");
    expect(dialog.textContent).toContain("its live cluster");
    expect(dialog.textContent).toContain("platform/charts/till");
    expect(dialog.textContent).toContain("platform/charts/**");
    expect(dialog.textContent).toContain("Architect, Ops manager");
    expect(dialog.textContent).toContain("24 Oct 2026 by Ada Okafor");
    expect(screen.getByRole("link", { name: "Fixture platform’s architect" }).getAttribute("href")).toBe("/p/fixture-platform/architect");
  });

  it("outlines a product another team runs with dashes, naming the team, and keys the two outlines only where one is drawn (AFK-2661, AFK-14305)", async () => {
    data = { products: [{ ...platform, archived: false }, { ...till, archived: false }], relationships: [hosting] };
    const { container, unmount } = render(<ClientLandscape clientId="c1" />);
    expect(screen.queryByRole("list", { name: "Key" })).toBeNull();
    expect(container.querySelector("[stroke-dasharray]")).toBeNull();
    unmount();

    data = { products: [{ ...platform, archived: false, managed: false, team: "Platform team" }, { ...till, archived: false }], relationships: [hosting] };
    const drawn = render(<ClientLandscape clientId="c1" />).container;
    // The box names the team that runs it (AFK-14305).
    expect(drawn.querySelector("#mermaid-l-p0")!.textContent).toContain("Run by Platform team");
    expect(drawn.querySelector("#mermaid-l-p1")!.textContent).not.toContain("Run by");
    expect(screen.getByRole("list", { name: "Key" }).textContent).toBe("afk runs itAnother team runs it");
    const box = (alias: string) => drawn.querySelector(`#mermaid-l-${alias} > rect`)!;
    // The platform gives, so it is p0; the till afk runs keeps its solid outline.
    expect(box("p0").getAttribute("stroke-dasharray")).toBe(UNMANAGED_DASH);
    expect(box("p0").getAttribute("stroke")).toBe("#89b4fa");
    expect(box("p1").getAttribute("stroke-dasharray")).toBeNull();
    await expectAccessible(document.body, "ClientLandscape unmanaged");
  });

  it("opens the relationship on a click on its line", async () => {
    data = { products: [{ ...platform, archived: false }, { ...till, archived: false }], relationships: [hosting] };
    render(<ClientLandscape clientId="c1" />);
    fireEvent.click(screen.getByRole("button", { name: /^Hosting · its live cluster/ }));
    expect((await screen.findByRole("dialog")).textContent).toContain("What Fixture platform gives Fixture till");
  });

  it("gathers each line's label by its mark where the drawing is framed, its labels drawn after every line", () => {
    framed = true;
    const site = { id: "p3", name: "Fixture site", slug: "fixture-site" };
    data = {
      products: [{ ...platform, archived: false }, { ...till, archived: false }, { ...site, archived: false }],
      relationships: [hosting, rel({ id: "r2", provider: platform, consumer: site, kind: "api", crosses: "orders" })],
    };
    render(<ClientLandscape clientId="c1" />);
    const lines = screen.getAllByRole("button");
    expect(lines.map((l) => l.textContent)).toEqual(["Hosting · its live cluster", "API · orders"]);
  });
});

// AFK-9161. The card is drawn only where a relationship holds; a first read
// that failed says so in the shared line in its place, with no head.
describe("How its products connect when its read fails (AFK-9161)", () => {
  it("says how the products connect couldn't be read, with no heading of that name", async () => {
    failure = "afk didn't answer in time (HTTP 504).";
    const { container } = render(<ClientLandscape clientId="c1" />);
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe("How the products connect couldn't be read. afk didn't answer in time (HTTP 504).");
    expect(screen.queryByRole("heading", { name: "How the products connect" })).toBeNull();
    expect(container.querySelector("h2, h3")).toBeNull();
    expect(container.textContent).toBe(line.textContent);
    await expectAccessible(document.body, "ClientLandscape failed");
  });

  it("draws nothing while its read is held", () => {
    const { container } = render(<ClientLandscape clientId="c1" />);
    expect(container.innerHTML).toBe("");
  });
});
