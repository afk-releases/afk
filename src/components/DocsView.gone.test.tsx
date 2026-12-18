// @vitest-environment jsdom
//
// AFK-7208: Docs opened on a `?doc=` whose read the door refuses with a 403,
// as it refuses a document that is gone, drops the link and its History
// with a replace and says so, at desk and on a phone, and never leaves
// *Loading…* standing.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocMeta } from "@/lib/domain/documents";
import { SidebarProvider } from "@/components/ui/sidebar";

const meta = (id: string, title: string): DocMeta => ({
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
});

// The URL as the browser holds it, so a replace the page makes is read back.
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
vi.mock("next/navigation", () => ({
  usePathname: () => "/p/fixture/docs",
  useSearchParams: () => new URLSearchParams(useSyncExternalStore(subscribe, () => window.location.search)),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: { docs: [meta("d1", "Goals")] }, missing: false, refresh: () => {} }),
}));
vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));
vi.mock("./TabTitle", () => ({ default: () => null, TAB_RANK: { doc: 1 } }));

const GONE = "That document is gone, or isn't one you can read.";
const pushes = vi.fn();

beforeEach(() => {
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const replace = window.history.replaceState.bind(window.history);
  vi.spyOn(window.history, "replaceState").mockImplementation((...a) => {
    replace(...a);
    listeners.forEach((l) => l());
  });
  vi.spyOn(window.history, "pushState").mockImplementation(pushes);
  replace(null, "", "/p/fixture/docs?doc=574afcdd-e1b9-4b8b-ba00-663ad8cf693c&history=all");
  // The door's refusal of a key it can't place, as it answers a gone document's read.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      String(url).startsWith("/api/docs/doc")
        ? new Response(JSON.stringify({ error: "afk refused this request: you hold no role where this is." }), { status: 403, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify({ designs: [] }), { status: 200, headers: { "content-type": "application/json" } }),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const { default: DocsView } = await import("./DocsView");

describe("Docs on a link to a document that is gone", () => {
  it("drops ?doc= and its History with a replace, says so, and leaves no Loading… standing", async () => {
    render(
      <SidebarProvider>
        <DocsView owner={{ kind: "product", id: "p1" }} />
      </SidebarProvider>,
    );
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(pushes).not.toHaveBeenCalled();
    // Once in the pane at desk, and once over the tree on a phone.
    expect(screen.getAllByText(GONE)).toHaveLength(2);
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(document.body.textContent).not.toMatch(/no role where this is/);
    expect(screen.getByRole("button", { name: "Goals" })).toBeTruthy();
  });
});
