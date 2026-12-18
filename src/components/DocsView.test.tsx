// @vitest-environment jsdom
//
// AFK-2052, Q8. Docs at a product's scope reads as accessible to axe with a
// tree in it: root and foldered documents, the designs the product owns, and
// one document open beside the tree.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignCard } from "@/lib/design-ref";
import type { DocMeta, DocWithWriter } from "@/lib/domain/documents";
import { SidebarProvider } from "@/components/ui/sidebar";
import { expectAccessible } from "./test-a11y";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

/** How the designs' read fails, where a test says (AFK-8509). */
let designsFail: (() => Promise<Response>) | null = null;

const meta = (id: string, title: string, folder = "", description = ""): DocMeta => ({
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
  description,
  folder,
  createdAt: "2026-10-01T08:00:00.000Z",
  updatedAt: "2026-10-20T08:00:00.000Z",
  acceptedAt: null,
});

const HOSTING = "Where the fixture product runs, and what each part of it is.";
const docs = [meta("d1", "Goals"), meta("d2", "Hosting", "architecture", HOSTING), meta("d3", "Glossary", "architecture/terms")];
const open: DocWithWriter = {
  ...meta("d2", "Hosting", "architecture", HOSTING),
  content: "# Hosting\n\nThe fixture product runs in one example cell.\n\n- A hub\n- A cell",
  writtenBy: { ref: "FIX-7", sessionId: "s1", title: "Fixture Do", href: "/sessions/s1" },
} as DocWithWriter;

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: { docs }, missing: false, refresh: () => {} }),
  useDoc: () => ({ doc: open, docLoading: false, selectedDocId: "d2", setSelectedDocId: () => {} }),
  isCompactViewport: () => false,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/p/fixture/docs",
  useSearchParams: () => new URLSearchParams("doc=d2"),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
// The header carries the terminal, the gauge and the sidebar toggle, each of
// which wants the app's providers; the tab's title wants the scope's.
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
  // jsdom has no scrolling; the viewer scrolls a newly opened doc to its top.
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  // The product's designs, which the tree lists under its documents.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => designsFail?.() ?? new Response(JSON.stringify({ designs: [design] }), { status: 200, headers: { "content-type": "application/json" } })),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  designsFail = null;
});

const { default: DocsView } = await import("./DocsView");

describe("Docs", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <SidebarProvider>
        <DocsView owner={{ kind: "product", id: "p1" }} />
      </SidebarProvider>,
    );
    await screen.findByText("Fixture checkout");
    await screen.findByText("The fixture product runs in one example cell.");
    await expectAccessible(document.body, "DocsView");
  });

  /* AFK-1970: a description under each title in the tree, and in full under the open document's title. */
  it("shows a document's description in its row and under its title, and none where it has none", async () => {
    render(
      <SidebarProvider>
        <DocsView owner={{ kind: "product", id: "p1" }} />
      </SidebarProvider>,
    );
    const shown = await screen.findAllByText(HOSTING);
    expect(shown).toHaveLength(2);
    expect(shown[0].closest("button")?.textContent).toBe(`Hosting${HOSTING}`);
    expect(shown[1].closest("article")?.querySelector("h1")?.textContent).toBe("Hosting");
    expect(screen.getByRole("button", { name: "Goals" })).toBeTruthy();
  });
});

describe("Docs whose designs' read fails (AFK-8509)", () => {
  it.each(FAILURES)("fed $name, says why where the designs go, and lists them once a read answers", async ({ reply, words }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    designsFail = reply;
    render(
      <SidebarProvider>
        <DocsView owner={{ kind: "product", id: "p1" }} />
      </SidebarProvider>,
    );
    expectFailureLine(await screen.findByText(`The designs couldn't be read. ${words}`));
    designsFail = null;
    await aMinuteOn();
    expect(await screen.findByText("Fixture checkout")).toBeTruthy();
    expect(screen.queryByText(/couldn't be read/)).toBeNull();
  });
});
