// @vitest-environment jsdom
//
// AFK-14482. A product's artefacts on its Docs: a section of their own in the
// tree column, under the tree and above the designs, counted apart in the
// header, and an open artefact's byline reading Artefact with no writer.
// AFK-14943: an artefact whose sources changed is marked on its row.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignCard } from "@/lib/design-ref";
import type { DocMeta, DocWithWriter } from "@/lib/domain/documents";
import { SidebarProvider } from "@/components/ui/sidebar";
import { expectAccessible } from "./test-a11y";
import DocByline from "./DocByline";

const meta = (id: string, title: string, over: Partial<DocMeta> = {}): DocMeta => ({
  id,
  productId: "p1",
  clientId: null,
  todoId: null,
  sessionId: null,
  roleJob: null,
  creatorSessionId: null,
  record: false,
  plan: false,
  artefact: false,
  title,
  description: "",
  folder: "",
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-20T08:00:00.000Z",
  acceptedAt: null,
  ...over,
});

const HLD = meta("a1", "High-level design: checkout", { artefact: true, description: "How a basket becomes an order." });
let listed: { docs: DocMeta[]; artefacts: DocMeta[] } = { docs: [], artefacts: [] };
let open: DocWithWriter | null = null;

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => (url.includes("/docs") ? { data: listed, missing: false, refresh: () => {} } : { data: null, missing: false, refresh: () => {} }),
  useDoc: () => ({ doc: open, docLoading: false, selectedDocId: open?.id ?? null, setSelectedDocId: () => {} }),
  isCompactViewport: () => false,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/p/fixture/docs",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
vi.mock("./PageHeader", () => ({
  default: ({ title, meta }: { title: string; meta?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
    </header>
  ),
}));
vi.mock("./TabTitle", () => ({ default: () => null, TAB_RANK: { doc: 1 } }));

const design: DesignCard = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Fixture checkout",
  version: 1,
  latest: 1,
  pinned: false,
  board: { file: "basket.html", title: "Basket", w: 390, h: 844 },
  boards: 2,
  still: "/api/designs/still.png",
  href: "/designs/11111111-1111-4111-8111-111111111111",
  updatedAt: "2026-10-20T08:00:00.000Z",
};

beforeEach(() => {
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ designs: [design] }), { status: 200, headers: { "content-type": "application/json" } })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  open = null;
});

const { default: DocsView } = await import("./DocsView");

function docsPage() {
  return render(
    <SidebarProvider>
      <DocsView owner={{ kind: "product", id: "p1" }} />
    </SidebarProvider>,
  );
}

describe("a product's artefacts on Docs", () => {
  it("sit in a section of their own under the tree and above the designs, counted apart in the header", async () => {
    listed = { docs: [meta("d1", "Goals"), meta("d2", "Hosting", { folder: "architecture" })], artefacts: [HLD] };
    docsPage();
    await screen.findByText("Fixture checkout");
    const sections = [...document.querySelectorAll("section[aria-label]")].map((s) => s.getAttribute("aria-label"));
    expect(sections).toEqual(["Artefacts", "Designs"]);
    const section = screen.getByRole("region", { name: "Artefacts" });
    expect(section.querySelector("button")?.textContent).toBe("High-level design: checkoutHow a basket becomes an order.");
    expect(document.querySelector("header")?.textContent).toBe("Docs2 docs · 1 artefact · 1 design");
    // The Artefacts head takes the Designs head's size and spacing at every width (AFK-14973).
    const head = (name: string) => screen.getByRole("region", { name }).querySelector("h2")!;
    expect(head("Artefacts").className.split(" ").filter((c) => /^(max-lg:|lg:)?(text|mt)-/.test(c))).toEqual(head("Designs").className.split(" ").filter((c) => /^(max-lg:|lg:)?(text|mt)-/.test(c)));
    const space = (name: string) => screen.getByRole("region", { name }).className.split(" ").filter((c) => /^(max-lg:|lg:)?(mt|gap)-/.test(c));
    expect(space("Artefacts")).toEqual(space("Designs"));
    // On a phone the count names the docs and the artefacts, and the designs' part drops.
    expect(document.querySelector("header span span")?.textContent).toBe(" · 1 design");
    expect(document.querySelector("header span span")?.className).toContain("max-lg:hidden");
    await expectAccessible(document.body, "DocsView with artefacts");
  });

  it("says the tree is empty, and leaves the artefacts below, where a product holds only artefacts", async () => {
    listed = { docs: [], artefacts: [HLD] };
    docsPage();
    await screen.findByText("Fixture checkout");
    expect(screen.getByText(/^No docs in the tree yet — this product's documentation, and it is canonical\./)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Artefacts" })).toBeTruthy();
    expect(document.querySelector("header")?.textContent).toBe("Docs1 artefact · 1 design");
  });

  it("has no section, and the words it always had, where a product holds none", async () => {
    listed = { docs: [], artefacts: [] };
    docsPage();
    await screen.findByText("Fixture checkout");
    expect(screen.queryByRole("region", { name: "Artefacts" })).toBeNull();
    expect(screen.getByText(/^No docs yet — this product's documentation/)).toBeTruthy();
  });

  it("opens an artefact with Artefact in its byline and no writer, on screen and on paper", async () => {
    listed = { docs: [meta("d1", "Goals")], artefacts: [HLD] };
    open = { ...HLD, content: "## Context\n\nThe basket.", writtenBy: { ref: "FIX-7", sessionId: "s1", title: "Fixture Do", href: "/sessions/s1" } };
    docsPage();
    const article = (await screen.findByText("The basket.")).closest("article")!;
    expect(article.textContent).toMatch(/Artefact · updated /);
    expect(article.textContent).not.toContain("FIX-7");
    expect(screen.getByRole("button", { name: "Print or save as PDF" })).toBeTruthy();
  });
});

describe("an artefact's Drawn from (AFK-14485)", () => {
  it("sits between the byline and the tabs on the open artefact", async () => {
    listed = { docs: [meta("d1", "Goals")], artefacts: [HLD] };
    open = { ...HLD, content: "## Context\n\nThe basket.", writtenBy: null, sources: [{ id: "d1", title: "Goals", version: 1, now: 2, productId: "p1", clientId: null }] };
    docsPage();
    await screen.findByText("The basket.");
    const facts = screen.getByText("Drawn from").closest("dl")!;
    const tabs = screen.getByRole("tablist");
    const byline = screen.getByText(/Artefact · updated /);
    expect(byline.compareDocumentPosition(facts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(facts.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(facts.textContent).toContain("Changed since: this version drew on version 1, and it is at version 2 now.");
  });
});

describe("an artefact whose sources changed (AFK-14943)", () => {
  it("leads its row's second line with Sources changed, in the warning colour with a triangle, before the description", async () => {
    listed = { docs: [meta("d1", "Goals")], artefacts: [{ ...HLD, sourcesChanged: true }, meta("a2", "Data model", { artefact: true, description: "Tables." })] };
    docsPage();
    await screen.findByText("Fixture checkout");
    const [changed, plain] = [...screen.getByRole("region", { name: "Artefacts" }).querySelectorAll("button")];
    expect(changed.textContent).toBe("High-level design: checkoutSources changed · How a basket becomes an order.");
    const mark = screen.getByText("Sources changed");
    expect(mark.className).toContain("text-warning");
    expect(mark.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(mark.parentElement?.className).toContain("line-clamp");
    expect(plain.textContent).toBe("Data modelTables.");
    await expectAccessible(document.body, "DocsView with an artefact whose sources changed");
  });

  it("shows the mark alone where the artefact has no description", async () => {
    listed = { docs: [], artefacts: [{ ...HLD, description: "", sourcesChanged: true }] };
    docsPage();
    await screen.findByText("Fixture checkout");
    expect(screen.getByRole("region", { name: "Artefacts" }).querySelector("button")?.textContent).toBe("High-level design: checkoutSources changed");
  });
});

describe("an artefact's byline", () => {
  it("reads Artefact where a folder goes, and names no writer, on screen and on paper", () => {
    const doc = { ...HLD, folder: "adr", content: "", writtenBy: { ref: "FIX-7", sessionId: "s1", title: "Fixture Do", href: "/sessions/s1" } } as DocWithWriter;
    const screenLine = render(<DocByline doc={doc} />).container.textContent;
    expect(screenLine).toMatch(/^Artefact · updated /);
    expect(screenLine).not.toMatch(/FIX-7|written|adr/);
    cleanup();
    expect(render(<DocByline doc={doc} printed={{ version: 4, at: "2026-10-11T12:00:00" }} />).container.textContent).toBe("Artefact · version 4 · 11 Oct 2026");
  });
});
